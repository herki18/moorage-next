import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  storageCleanupActivityAt,
  threadIdle,
  worktreeSettlementChain,
} from "../../storageCleanup.ts";

/** A thread as far as its files go. Times are milliseconds. */
export interface StorageThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly folder: string | null;
  readonly state: "open" | "finished" | "deleted";
  /** Since when nobody needs its files, or null while it is open. */
  readonly finishedAt: number | null;
  readonly lastUsed: number;
  readonly isBusy: boolean;
}

/** By the clean-up's own rules: a subagent's thread is finished once the one that started it is. */
function finishedAt(
  thread: OrchestrationV2ThreadShell,
  all: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  now: number,
  settings: ServerSettings,
): number | null {
  if (!threadIdle(thread, now, settings)) return null;
  const active = storageCleanupActivityAt(thread);
  if (thread.archivedAt !== null)
    return Math.max(DateTime.toEpochMillis(thread.archivedAt), active);
  const settledAt = worktreeSettlementChain(thread, all, now, settings).at(-1)?.settledAt;
  return settledAt == null ? null : Math.max(DateTime.toEpochMillis(settledAt), active);
}

/** Every thread there ever was, with the last one first. Reading many takes a moment. */
export const readStorageThreads = Effect.fn("storage.readThreads")(function* (
  settings: ServerSettings,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const snapshot = yield* projections.getShellSnapshot().pipe(NodeSqliteClient.readOnly);
  const deleted = yield* sql<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly title: string | null;
    readonly folder: string | null;
    readonly deletedAt: string;
  }>`
    SELECT thread_id AS "id", project_id AS "projectId", deleted_at AS "deletedAt",
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.title') END AS "title",
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
        AS "folder"
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);
  const now = yield* Clock.currentTimeMillis;
  const shells = [...snapshot.threads, ...snapshot.archivedThreads];
  const byId = new Map(shells.map((thread) => [thread.id, thread]));
  const threads: StorageThread[] = shells.map((thread) => {
    const finished = finishedAt(thread, byId, now, settings);
    return {
      id: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      folder: thread.worktreePath,
      state: finished === null ? "open" : "finished",
      finishedAt: finished,
      lastUsed: storageCleanupActivityAt(thread),
      isBusy: !threadIdle(thread, now, settings),
    };
  });
  for (const row of deleted) {
    const at = Date.parse(row.deletedAt);
    threads.push({
      id: row.id,
      projectId: row.projectId,
      title: row.title ?? "",
      folder: row.folder,
      state: "deleted",
      finishedAt: at,
      lastUsed: at,
      isBusy: false,
    });
  }
  return threads.toSorted((left, right) => right.lastUsed - left.lastUsed);
});
