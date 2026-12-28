import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { storageCleanupActivityAt, threadIdle } from "../../storageCleanup.ts";

/** A thread as far as its files go. Times are milliseconds. */
export interface StorageThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly folder: string | null;
  /** Open also while a thread above it is. */
  readonly state: "open" | "finished" | "deleted";
  /** Since when it and all threads above it are finished, or null while one is open. */
  readonly finishedAt: number | null;
  /**
   * Its files can be wanted although it is finished: a task will run in it or in one above it
   * again, a goal isn't reached, or nobody here can tell about the thread above it.
   */
  readonly mayGoOn: boolean;
  readonly lastUsed: number;
  readonly isBusy: boolean;
  /** Those above it, for which a helper or a side chat works. */
  readonly above: ReadonlyArray<ThreadId>;
  /** Which of all these are in the archive: one that comes back can still be called settled. */
  readonly archived: ReadonlyArray<ThreadId>;
}

/** What is known of a thread by itself. */
interface Known extends Pick<StorageThread, "id" | "projectId" | "title" | "folder"> {
  readonly parentThreadId: ThreadId | null;
  readonly relationship: "fork" | "subagent" | null;
  readonly isSideChat: boolean;
  /** The one above it is on another computer, or can't be read. */
  readonly isUnclear: boolean;
  /** Null for one that was deleted. */
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly deletedAt: number;
}

const knownOf = (shell: OrchestrationV2ThreadShell): Known => ({
  id: shell.id,
  projectId: shell.projectId,
  title: shell.title,
  folder: shell.worktreePath,
  parentThreadId: shell.lineage.parentThreadId,
  relationship: shell.lineage.relationshipToParent,
  isSideChat: shell.lineage.sideChat === true,
  isUnclear: shell.delegatedFrom != null,
  shell,
  deletedAt: 0,
});

/** The deleted ones, or only this one of them. */
const readDeleted = Effect.fnUntraced(function* (id: ThreadId | null) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string | null;
    readonly folder: string | null;
    readonly deletedAt: string;
    readonly isReadable: number;
    readonly parentThreadId: ThreadId | null;
    readonly relationship: Known["relationship"];
    readonly sideChat: number | null;
    readonly isElsewhere: number;
  }>`
    SELECT id, projectId, deletedAt, isReadable,
      json_extract(payload, '$.title') AS "title",
      json_extract(payload, '$.worktreePath') AS "folder",
      json_extract(payload, '$.lineage.parentThreadId') AS "parentThreadId",
      json_extract(payload, '$.lineage.relationshipToParent') AS "relationship",
      json_extract(payload, '$.lineage.sideChat') AS "sideChat",
      json_type(payload, '$.delegatedFrom') IS 'object' AS "isElsewhere"
    FROM (
      SELECT thread_id AS "id", project_id AS "projectId", deleted_at AS "deletedAt",
        json_valid(payload_json) AS "isReadable",
        CASE WHEN json_valid(payload_json) THEN payload_json END AS "payload"
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NOT NULL ${id === null ? sql`` : sql`AND thread_id = ${id}`}
    )
  `;
  return rows.map(({ title, deletedAt, isReadable, sideChat, isElsewhere, ...row }): Known => ({
    ...row,
    title: title ?? "",
    isSideChat: sideChat === 1,
    isUnclear: isReadable !== 1 || isElsewhere === 1,
    shell: null,
    deletedAt: Date.parse(deletedAt),
  }));
}, NodeSqliteClient.readOnly);

/** As T3 Code's clean-up: each run works on what the ones before left. */
const readScheduled = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string }>`
    SELECT thread_id AS "id" FROM scheduled_tasks WHERE enabled = 1 AND thread_id IS NOT NULL
  `;
  return new Set(rows.map(({ id }) => id));
}).pipe(NodeSqliteClient.readOnly);

/** The IDs of all threads, also of deleted ones. */
export const readThreadIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: ThreadId }>`
    SELECT thread_id AS "id" FROM orchestration_v2_projection_threads
  `;
  return rows.map(({ id }) => id);
}).pipe(NodeSqliteClient.readOnly);

/** A helper is settled by itself once its result is there, which says nothing about its files. */
const isBelow = ({ relationship, isSideChat }: Known) => relationship === "subagent" || isSideChat;

interface Around {
  readonly find: (id: ThreadId) => Known | undefined;
  readonly scheduled: ReadonlySet<string>;
  readonly now: number;
  readonly settings: ServerSettings;
}

/** What ends a thread by itself. `above` for a helper nobody settled, which ends with its thread. */
function endOf({ shell, deletedAt, relationship }: Known, { now, settings }: Around) {
  if (shell === null) return deletedAt;
  if (!threadIdle(shell, now, settings)) return null;
  const ended = shell.archivedAt ?? shell.settledAt;
  if (ended != null) return DateTime.toEpochMillis(ended);
  const isKeptOpen = shell.settledOverride === "active" || shell.pinnedAt != null;
  return relationship === "subagent" && !isKeptOpen ? "above" : null;
}

function threadOf(thread: Known, around: Around): StorageThread {
  const { shell, deletedAt } = thread;
  const above: ThreadId[] = [];
  const archived: ThreadId[] = [];
  let mayGoOn = false;
  let finishedAt: number | null = 0;
  for (let one: Known | undefined = thread; one !== undefined && finishedAt !== null;) {
    if (one.shell?.archivedAt != null) archived.push(one.id);
    const goal = one.shell?.goal;
    mayGoOn ||=
      one.isUnclear || around.scheduled.has(one.id) || (goal != null && goal.status !== "complete");
    const end = endOf(one, around);
    const active = one.shell === null ? 0 : storageCleanupActivityAt(one.shell);
    finishedAt = end === null ? null : Math.max(finishedAt, active, end === "above" ? 0 : end);
    if (finishedAt === null || !isBelow(one)) break;
    const next: ThreadId | null = one.parentThreadId;
    one =
      next === null || next === thread.id || above.includes(next) ? undefined : around.find(next);
    if (one !== undefined) above.push(one.id);
    else {
      mayGoOn = true;
      if (end === "above") finishedAt = null;
    }
  }
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    folder: thread.folder,
    state: shell === null ? "deleted" : finishedAt === null ? "open" : "finished",
    finishedAt,
    mayGoOn,
    lastUsed: shell === null ? deletedAt : storageCleanupActivityAt(shell),
    isBusy: shell !== null && !threadIdle(shell, around.now, around.settings),
    above,
    archived,
  };
}

/** Every thread there ever was, with the last one first. Reading many takes a moment. */
export const readStorageThreads = Effect.fn("storage.readThreads")(function* (
  settings: ServerSettings,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
  const shells = [...snapshot.threads, ...snapshot.archivedThreads].map(knownOf);
  const known = [...shells, ...(yield* readDeleted(null))];
  const byId = new Map(known.map((one) => [one.id, one]));
  const around: Around = {
    find: (id) => byId.get(id),
    scheduled: yield* readScheduled,
    now: yield* Clock.currentTimeMillis,
    settings,
  };
  return known
    .map((one) => threadOf(one, around))
    .toSorted((left, right) => right.lastUsed - left.lastUsed);
});

/** Only these, as they are at this moment. One that is gone is left out. */
export const readTheseThreads = Effect.fn("storage.readTheseThreads")(function* (
  ids: ReadonlyArray<ThreadId>,
  settings: ServerSettings,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const known = new Map<ThreadId, Known>();
  const waiting = [...ids];
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (known.has(id)) continue;
    const shell = yield* projections.getThreadShell(id).pipe(NodeSqliteClient.readOnly);
    const [one] =
      shell === null || shell.deletedAt != null ? yield* readDeleted(id) : [knownOf(shell)];
    if (one === undefined) continue;
    known.set(id, one);
    if (isBelow(one) && one.parentThreadId !== null) waiting.push(one.parentThreadId);
  }
  const around: Around = {
    find: (id) => known.get(id),
    scheduled: yield* readScheduled,
    now: yield* Clock.currentTimeMillis,
    settings,
  };
  return ids.flatMap((id) => {
    const one = known.get(id);
    return one === undefined ? [] : [threadOf(one, around)];
  });
});
