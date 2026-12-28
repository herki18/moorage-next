import { ProjectId, RunId, ThreadId, type MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ServerSelfUpdateError,
  type ServerSelfUpdateResult,
  type ServerUpdateBlockerTask,
  type ServerUpdateBlockerTurn,
  ServerUpdateDrainError,
  type ServerUpdateDrainFinishedItem,
  type ServerUpdateFailure,
  type ServerUpdateDrainWaitingItem,
  type ServerUpdateNonBlockingWatch,
  type ServerUpdateStatus,
  type ServerUpdateSummary,
} from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as HttpClient from "effect/http/HttpClient";

import packageJson from "../../package.json" with { type: "json" };
import {
  hasPendingBackgroundTasksArraySql,
  pendingBackgroundTaskJsonSql,
} from "../background/KeepAwake.ts";
import { resolveMirrorVersion, resolveNewestVersion } from "../cli/update.ts";
import * as SelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  parseServiceState,
  SERVICE_STATE_FILE,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "../orchestration-v2/pullRequestWatch.ts";
import * as UpdateDrainGate from "../orchestration-v2/UpdateDrainGate.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as UpdateDrainHold from "./UpdateDrainHold.ts";

const FIRST_CHECK_DELAY = Duration.minutes(1);
const CHECK_INTERVAL = Duration.minutes(10);
const WORK_CHANGE_DEBOUNCE = Duration.millis(150);
const INSTALL_WATCHDOG_TIMEOUT = Duration.minutes(3);
const INSTALL_WATCHDOG_MAX_TIMEOUT = Duration.minutes(30);
const FAILED_INSTALL_RETRY_BACKOFF = Duration.hours(6);
const MAX_REFUSED_UPDATES = 20;
const EVENT_STREAM_BACKOFF = Schedule.exponential("2 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(2))),
  ),
);

const WORK_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "provider-thread.updated",
  "subagent.updated",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.metadata-updated",
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.deleted",
]);

/** An agent also updates on every progress note, and only its end can let an update go on. */
const mayChangeWork = (event: OrchestrationV2DomainEvent) =>
  WORK_EVENTS.has(event.type) &&
  !(event.type === "subagent.updated" && event.payload.status === "running");

interface TaskRow {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly runId: string | null;
  readonly taskId: string | null;
  readonly kind: string;
  readonly label: string | null;
  readonly description: string | null;
  readonly startedAt: string | null;
}

/** The turn whose interruption stops what `threadId` still has at work in the background. */
const latestStartedRunSql = (sql: SqlClient.SqlClient, threadId: Statement.Fragment) => sql`(
  SELECT owner_run.run_id
  FROM orchestration_v2_projection_runs AS owner_run
  WHERE owner_run.thread_id = ${threadId}
    AND owner_run.status NOT IN ('queued', 'preparing', 'starting')
  ORDER BY owner_run.ordinal DESC
  LIMIT 1
)`;

interface AvailableRelease {
  readonly version: string;
  readonly downloadedAt: string | null;
  readonly waitingSince: string;
  readonly autoDrainAnchorAt: string;
}

/** Installs `available`, so a release that arrives during the drain is the one installed. */
interface ActiveDrain {
  readonly startedAt: string;
  readonly deadlineAt: string;
  readonly limitMinutes: number;
  readonly automatic: boolean;
  readonly runningTurns: ReadonlyArray<ServerUpdateBlockerTurn>;
  readonly initialTotalCount: number;
  readonly finished: ReadonlyArray<ServerUpdateDrainFinishedItem>;
  readonly deadlineFiber: Fiber.Fiber<void, never> | null;
}

interface InstallFailure extends ServerUpdateFailure {
  /** A good download settles a failed one, but not an install that failed. */
  readonly step: "download" | "install";
  /** When the server may try this version by itself again; null when only a person may. */
  readonly retryAt: number | null;
}

interface DrainInternalState {
  readonly available: AvailableRelease | null;
  readonly drain: ActiveDrain | null;
  readonly installingVersion: string | null;
  /** What clients see. Whether a version may be tried again is in `failures`. */
  readonly lastFailure: InstallFailure | null;
  /** By version, for this server run, so that one release's failure can't undo another's. */
  readonly failures: ReadonlyMap<string, InstallFailure>;
  readonly autoDrainFiber: Fiber.Fiber<void, never> | null;
  readonly installWatchdogFiber: Fiber.Fiber<void, never> | null;
}

const INITIAL_INTERNAL_STATE: DrainInternalState = {
  available: null,
  drain: null,
  installingVersion: null,
  lastFailure: null,
  failures: new Map(),
  autoDrainFiber: null,
  installWatchdogFiber: null,
};

const isAutomaticRetrySuppressed = (
  { failures }: DrainInternalState,
  version: string,
  nowMs: number,
): boolean => {
  const failure = failures.get(version);
  return failure !== undefined && (failure.retryAt === null || nowMs < failure.retryAt);
};

const extractFailureReason = (cause: Cause.Cause<unknown>, fallback: string): string => {
  const err = Cause.squash(cause);
  const raw =
    typeof err === "object" && err !== null && "reason" in err && typeof err.reason === "string"
      ? err.reason
      : err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "";
  const line = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length === 0 ? fallback : line.length > 240 ? `${line.slice(0, 237)}...` : line;
};

/**
 * A release that did not start here, or refused this server, stays a person's decision, whatever a
 * later try ran into.
 */
const withFailure = (state: DrainInternalState, failure: InstallFailure) => {
  const earlier = state.failures.get(failure.version);
  const lastFailure =
    earlier?.retryAt === null ? { ...failure, step: earlier.step, retryAt: null } : failure;
  return { lastFailure, failures: new Map(state.failures).set(failure.version, lastFailure) };
};

/** The launcher notes a code; the person reads this. The code stays in the server's log. */
const launcherFailureReason = (code: string | undefined): string => {
  switch (code) {
    case "db-backup-failed":
      return "the database could not be copied first, so nothing was changed.";
    case "target-runtime-missing":
      return "the downloaded version was incomplete.";
    case "state-dir-owned":
      return "another server is using this server's files.";
    default:
      return "the new version did not start, so the update was undone.";
  }
};

interface WorkSnapshot {
  readonly runningTurns: ReadonlyArray<ServerUpdateBlockerTurn>;
  readonly backgroundTasks: ReadonlyArray<ServerUpdateBlockerTask>;
  readonly nonBlockingWatches: ReadonlyArray<ServerUpdateNonBlockingWatch>;
  readonly waiting: ReadonlyArray<ServerUpdateDrainWaitingItem>;
}

const EMPTY_WORK_SNAPSHOT: WorkSnapshot = {
  runningTurns: [],
  backgroundTasks: [],
  nonBlockingWatches: [],
  waiting: [],
};

const isBlockingWorkEmpty = ({ runningTurns, backgroundTasks, waiting }: WorkSnapshot): boolean =>
  runningTurns.length === 0 &&
  backgroundTasks.length === 0 &&
  !waiting.some((item) => item.sending === "sent");

const threadIdsOf = (items: ReadonlyArray<ServerUpdateDrainWaitingItem>): ReadonlyArray<ThreadId> =>
  Array.from(new Set(items.map((item) => item.threadId)));

const sameThreadIds = (left: ReadonlyArray<ThreadId>, right: ReadonlyArray<ThreadId>): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

const summarizeStatus = (status: ServerUpdateStatus): ServerUpdateSummary => ({
  currentVersion: status.currentVersion,
  managed: status.managed,
  phase: status.phase,
  availableVersion: status.availableVersion,
  runningCount: status.runningTurns.length + status.backgroundTasks.length,
  deadlineAt: status.drain?.deadlineAt ?? null,
  waitingThreadIds: threadIdsOf(status.waiting.filter((item) => item.sending !== "sent")),
  sendNowThreadIds:
    status.phase === "draining"
      ? threadIdsOf(status.waiting.filter((item) => item.sending === "held"))
      : [],
});

const summariesEqual = (left: ServerUpdateSummary, right: ServerUpdateSummary): boolean =>
  left.currentVersion === right.currentVersion &&
  left.managed === right.managed &&
  left.phase === right.phase &&
  left.availableVersion === right.availableVersion &&
  left.runningCount === right.runningCount &&
  left.deadlineAt === right.deadlineAt &&
  sameThreadIds(left.waitingThreadIds, right.waitingThreadIds) &&
  sameThreadIds(left.sendNowThreadIds, right.sendNowThreadIds);

export class ServerUpdateDrain extends Context.Service<
  ServerUpdateDrain,
  {
    readonly getStatus: Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly subscribeStatus: Stream.Stream<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly subscribeSummary: Stream.Stream<ServerUpdateSummary, ServerUpdateDrainError>;
    /** Holds new turns, lets running ones finish, then installs the available release. */
    readonly startDrain: Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly cancelDrain: Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    /** Starts the messages a drain holds on one thread; the drain waits for them too. */
    readonly sendNow: (
      threadId: ThreadId,
    ) => Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly installNow: Effect.Effect<
      ServerSelfUpdateResult,
      ServerUpdateDrainError | ServerSelfUpdateError
    >;
    /** Every other way to update goes through here, so it holds new turns while it installs. */
    readonly update: SelfUpdate.ServerSelfUpdate["Service"]["update"];
  }
>()("t3/moorage/ServerUpdateDrain") {}

const make = Effect.gen(function* () {
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const selfUpdate = yield* SelfUpdate.ServerSelfUpdate;
  const refusedUpdates = yield* SelfUpdate.RefusedUpdates;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const settings = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const httpClient = yield* HttpClient.HttpClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
  const drainHold = yield* UpdateDrainHold.UpdateDrainHold;
  const scope = yield* Effect.scope;
  const scopeClosingRef = yield* Ref.make(false);
  // Forked before registering the finalizer so LIFO scope close sets scopeClosingRef before interrupting installs.
  const installScope = yield* Scope.fork(scope);
  yield* Scope.addFinalizer(scope, Ref.set(scopeClosingRef, true));

  const currentVersion = packageJson.version;
  const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
  const stateRef = yield* Ref.make<DrainInternalState>(INITIAL_INTERNAL_STATE);
  const stateLock = yield* Semaphore.make(1);
  const statusPubSub = yield* PubSub.sliding<ServerUpdateStatus>(16);
  const summaryPubSub = yield* PubSub.sliding<ServerUpdateSummary>(16);

  const readWorkSnapshot = Effect.fn("ServerUpdateDrain.readWorkSnapshot")(function* (
    draining: boolean,
  ) {
    const sentNow = yield* drainGate.sentNow;
    const [runRows, taskRows, agentRows, watchRows] = yield* Effect.all([
      sql<{
        readonly runId: string;
        readonly threadId: string;
        readonly threadTitle: string;
        readonly projectId: string;
        readonly projectTitle: string;
        readonly providerInstanceId: string;
        readonly driver: string;
        readonly status: string;
        readonly requestedAt: string;
        readonly startedAt: string | null;
        readonly model: string | null;
        readonly queueHeld: number | null;
        readonly userMessageId: string | null;
        readonly messageCreatedBy: string | null;
        readonly messageScheduledTaskId: string | null;
        readonly parentThreadId: string | null;
        readonly threadCanStart: number;
        readonly mayStartDuringDrain: number;
      }>`
        SELECT
          run.run_id AS runId,
          run.thread_id AS threadId,
          COALESCE(thread.title, '') AS threadTitle,
          COALESCE(thread.project_id, '') AS projectId,
          COALESCE(project.title, '') AS projectTitle,
          COALESCE(run.provider_instance_id, run.provider) AS providerInstanceId,
          run.provider AS driver,
          run.status AS status,
          run.requested_at AS requestedAt,
          CASE WHEN json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.startedAt') END AS startedAt,
          CASE WHEN json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.modelSelection.model') END AS model,
          CASE WHEN json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.queueHeld') END AS queueHeld,
          CASE WHEN json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.userMessageId') END AS userMessageId,
          CASE WHEN json_valid(msg.payload_json)
            THEN json_extract(msg.payload_json, '$.createdBy') END AS messageCreatedBy,
          CASE WHEN json_valid(msg.payload_json)
            THEN json_extract(msg.payload_json, '$.scheduledTaskId') END AS messageScheduledTaskId,
          thread.archived_at IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_runs AS blocker
              WHERE blocker.thread_id = run.thread_id AND blocker.status = 'waiting'
            )
            AND NOT EXISTS (
              SELECT 1
              FROM orchestration_v2_effect_outbox AS held_resume
              WHERE held_resume.thread_id = run.thread_id
                AND held_resume.status IN ('pending', 'running')
                AND held_resume.effect_type = 'provider-runtime.continue'
            ) AS threadCanStart,
          CASE WHEN json_valid(thread.payload_json)
              AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            THEN json_extract(thread.payload_json, '$.lineage.parentThreadId') END AS parentThreadId,
          ${
            draining
              ? UpdateDrainGate.mayStartDuringDrainSql(sql, sql`run.run_id`, sentNow)
              : sql`1`
          } AS mayStartDuringDrain
        FROM orchestration_v2_projection_runs AS run
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        LEFT JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = run.thread_id
        LEFT JOIN projection_projects AS project
          ON project.project_id = thread.project_id
        LEFT JOIN orchestration_v2_projection_messages AS msg
          ON msg.message_id = CASE WHEN json_valid(run.payload_json)
            THEN json_extract(run.payload_json, '$.userMessageId') END
        WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND thread.deleted_at IS NULL
        ORDER BY run.requested_at ASC, run.ordinal ASC
      `.pipe(NodeSqliteClient.readOnly),
      sql<TaskRow>`
        SELECT
          provider_thread.thread_id AS threadId,
          COALESCE(thread.title, '') AS threadTitle,
          COALESCE(thread.project_id, '') AS projectId,
          COALESCE(project.title, '') AS projectTitle,
          ${latestStartedRunSql(sql, sql`provider_thread.thread_id`)} AS runId,
          json_extract(task.value, '$.taskId') AS taskId,
          COALESCE(json_extract(task.value, '$.kind'), 'background_task') AS kind,
          json_extract(task.value, '$.label') AS label,
          json_extract(task.value, '$.description') AS description,
          json_extract(task.value, '$.startedAt') AS startedAt
        FROM orchestration_v2_projection_provider_threads AS provider_thread
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = provider_thread.thread_id
        LEFT JOIN projection_projects AS project
          ON project.project_id = thread.project_id
        JOIN json_each(
          CASE WHEN json_valid(provider_thread.payload_json)
          THEN provider_thread.payload_json ELSE '{}' END,
          '$.pendingBackgroundTasks'
        ) AS task
        WHERE ${hasPendingBackgroundTasksArraySql(sql)}
          AND thread.deleted_at IS NULL
          AND ${pendingBackgroundTaskJsonSql(sql)}
      `.pipe(NodeSqliteClient.readOnly),
      // Claude's agents outlive the turn that started them without being among the pending tasks
      // above. While that turn, or the agent that started this one, still works, it holds up the
      // update itself; a turn that waits for a person does not.
      sql<TaskRow>`
        SELECT
          agent.thread_id AS threadId,
          COALESCE(thread.title, '') AS threadTitle,
          COALESCE(thread.project_id, '') AS projectId,
          COALESCE(project.title, '') AS projectTitle,
          ${latestStartedRunSql(sql, sql`agent.thread_id`)} AS runId,
          agent.subagent_id AS taskId,
          'subagent' AS kind,
          CASE WHEN json_valid(agent.payload_json)
            THEN json_extract(agent.payload_json, '$.title') END AS label,
          NULL AS description,
          agent.started_at AS startedAt
        FROM orchestration_v2_projection_subagents AS agent
          INDEXED BY orchestration_v2_projection_subagents_running_native_idx
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = agent.thread_id
        LEFT JOIN projection_projects AS project
          ON project.project_id = thread.project_id
        WHERE agent.origin = 'provider_native' AND agent.status = 'running'
          AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS own_run
            WHERE own_run.run_id = agent.run_id
              AND own_run.status IN ('preparing', 'starting', 'running')
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents AS parent
            WHERE parent.child_thread_id = agent.thread_id
              AND parent.origin = 'provider_native' AND parent.status = 'running'
          )
      `.pipe(NodeSqliteClient.readOnly),
      sql<{
        readonly threadId: string;
        readonly threadTitle: string;
        readonly projectId: string;
        readonly projectTitle: string;
        readonly prNumber: number | null;
        readonly prTitle: string | null;
        readonly repository: string | null;
        readonly startedAt: string | null;
      }>`
        SELECT
          thread.thread_id AS threadId,
          COALESCE(thread.title, '') AS threadTitle,
          COALESCE(thread.project_id, '') AS projectId,
          COALESCE(project.title, '') AS projectTitle,
          json_extract(link.value, '$.number') AS prNumber,
          json_extract(link.value, '$.title') AS prTitle,
          json_extract(link.value, '$.repository') AS repository,
          COALESCE(
            json_extract(link.value, '$.watch.startedAt'),
            json_extract(link.value, '$.watch.updatedAt'),
            thread.updated_at
          ) AS startedAt
        FROM (
          SELECT thread_id, title, project_id, updated_at, payload_json
          FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
          WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
        ) AS thread
        LEFT JOIN projection_projects AS project
          ON project.project_id = thread.project_id
        JOIN json_each(
          CASE WHEN json_valid(thread.payload_json) THEN thread.payload_json ELSE '{}' END,
          '$.pullRequests'
        ) AS link
        WHERE json_type(link.value, '$.watch') = 'object'
          AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
          AND IFNULL(json_extract(link.value, '$.watch.checksPending'), 1) = 1
      `.pipe(NodeSqliteClient.readOnly),
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new ServerUpdateDrainError({
            operation: "status",
            reason: "Failed to read active server work.",
            cause,
          }),
      ),
    );

    const runningTurns: Array<ServerUpdateBlockerTurn> = [];
    const waiting: Array<ServerUpdateDrainWaitingItem> = [];
    for (const row of runRows) {
      // Only the gate lets a starting run go on, so one it refuses waits, whatever it has recorded.
      const held = draining && row.status === "starting" && row.mayStartDuringDrain !== 1;
      const isRunning =
        row.status === "preparing" ||
        row.status === "running" ||
        (row.status === "starting" && !held);
      if (isRunning) {
        runningTurns.push({
          runId: RunId.make(row.runId),
          threadId: ThreadId.make(row.threadId),
          threadTitle: row.threadTitle,
          projectId: ProjectId.make(row.projectId),
          projectTitle: row.projectTitle,
          providerInstanceId: ProviderInstanceId.make(row.providerInstanceId),
          driver: row.driver,
          model: row.model ?? row.driver,
          parentThreadId: row.parentThreadId === null ? null : ThreadId.make(row.parentThreadId),
          startedAt: row.startedAt ?? row.requestedAt,
        });
        continue;
      }
      if (!draining) continue;
      if (!(held || (row.status === "queued" && row.queueHeld !== 1))) continue;
      const isSteer =
        row.userMessageId !== null &&
        (yield* drainGate.isSteerMessage(row.userMessageId as MessageId));
      const kind: ServerUpdateDrainWaitingItem["kind"] =
        row.messageScheduledTaskId !== null
          ? "scheduled"
          : isSteer
            ? "steer_message"
            : row.messageCreatedBy === "agent"
              ? "agent"
              : "user_message";
      waiting.push({
        runId: RunId.make(row.runId),
        threadId: ThreadId.make(row.threadId),
        threadTitle: row.threadTitle,
        projectId: ProjectId.make(row.projectId),
        projectTitle: row.projectTitle,
        kind,
        // A message its thread cannot take up must neither hold up the update nor offer Send now.
        sending:
          row.threadCanStart !== 1
            ? "blocked"
            : row.status === "queued" && sentNow.has(RunId.make(row.runId))
              ? "sent"
              : "held",
        queuedAt: row.requestedAt,
      });
    }

    const seenFallbackTaskKeys = new Map<string, number>();
    const backgroundTasks: Array<ServerUpdateBlockerTask> = [...taskRows, ...agentRows].map(
      (row) => {
        const label = row.label ?? row.description ?? undefined;
        let taskId = row.taskId;
        if (taskId === null) {
          const baseKey = [row.threadId, row.kind, row.startedAt ?? "", label ?? ""].join(":");
          const seenCount = seenFallbackTaskKeys.get(baseKey) ?? 0;
          seenFallbackTaskKeys.set(baseKey, seenCount + 1);
          taskId = seenCount === 0 ? baseKey : `${baseKey}#${seenCount}`;
        }
        return {
          taskId,
          kind: row.kind,
          ...(label === undefined ? {} : { label }),
          runId: row.runId === null ? null : RunId.make(row.runId),
          threadId: ThreadId.make(row.threadId),
          threadTitle: row.threadTitle,
          projectId: ProjectId.make(row.projectId),
          projectTitle: row.projectTitle,
          startedAt: row.startedAt,
        };
      },
    );

    const nonBlockingWatches: Array<ServerUpdateNonBlockingWatch> = watchRows.map((row) => ({
      threadId: ThreadId.make(row.threadId),
      threadTitle: row.threadTitle,
      projectId: ProjectId.make(row.projectId),
      projectTitle: row.projectTitle,
      ...(typeof row.prNumber === "number" && Number.isInteger(row.prNumber)
        ? { prNumber: row.prNumber }
        : {}),
      ...(row.prTitle ? { prTitle: row.prTitle } : {}),
      ...(row.repository ? { repository: row.repository } : {}),
      startedAt: row.startedAt,
    }));

    return {
      runningTurns,
      backgroundTasks,
      nonBlockingWatches,
      waiting,
    } satisfies WorkSnapshot;
  });

  const buildStatus = (
    internal: DrainInternalState,
    snapshot: WorkSnapshot,
  ): ServerUpdateStatus => {
    const availableVersion = internal.installingVersion ?? internal.available?.version ?? null;
    return {
      currentVersion,
      managed: launcher.managed,
      phase:
        internal.installingVersion !== null
          ? "installing"
          : internal.drain !== null
            ? "draining"
            : internal.available !== null
              ? "waiting"
              : "idle",
      availableVersion,
      downloadedAt: internal.available?.downloadedAt ?? null,
      waitingSince: internal.available?.waitingSince ?? null,
      lastFailure:
        internal.lastFailure === null || internal.installingVersion !== null
          ? null
          : { version: internal.lastFailure.version, reason: internal.lastFailure.reason },
      runningTurns: snapshot.runningTurns,
      backgroundTasks: snapshot.backgroundTasks,
      nonBlockingWatches: snapshot.nonBlockingWatches,
      waiting: snapshot.waiting,
      drain:
        internal.drain === null
          ? null
          : {
              startedAt: internal.drain.startedAt,
              deadlineAt: internal.drain.deadlineAt,
              limitMinutes: internal.drain.limitMinutes,
              automatic: internal.drain.automatic,
              initialTotalCount: internal.drain.initialTotalCount,
              finished: internal.drain.finished,
            },
    };
  };

  const publishStatus = Effect.fn("ServerUpdateDrain.publishStatus")(function* (
    status: ServerUpdateStatus,
  ) {
    yield* PubSub.publish(statusPubSub, status);
    yield* PubSub.publish(summaryPubSub, summarizeStatus(status));
  });

  const readLauncherUpdate = () =>
    fs.readFileString(statePath).pipe(
      Effect.map((text) => parseServiceState(text)?.update),
      Effect.orElseSucceed(() => undefined),
    );

  const holdsTurns = (state: DrainInternalState) =>
    state.drain !== null || state.installingVersion !== null;

  const reopenGate = drainGate.endDrain.pipe(Effect.andThen(outbox.notifyAvailable(["turns"], 64)));

  /** Ends a drain or install that stays on this version; what it held starts now. */
  const releaseHeldTurns = drainHold.release.pipe(Effect.andThen(reopenGate));

  const interruptOtherFiber = (fiber: Fiber.Fiber<void, never> | null) =>
    Effect.suspend(() =>
      fiber === null || fiber === Fiber.getCurrent()
        ? Effect.void
        : Fiber.interrupt(fiber).pipe(Effect.ignore),
    );

  const beginGateAndReadSnapshot = Effect.fn("ServerUpdateDrain.beginGateAndReadSnapshot")(
    function* (alreadyDraining: boolean) {
      if (!alreadyDraining) {
        yield* drainGate.beginDrain;
      }
      return yield* readWorkSnapshot(true).pipe(
        Effect.onError(() => (alreadyDraining ? Effect.void : reopenGate)),
      );
    },
  );

  const withStateLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    stateLock.withPermits(1)(Effect.uninterruptible(effect));

  const publishCurrent = Effect.fn("ServerUpdateDrain.publishCurrent")(function* () {
    const current = yield* Ref.get(stateRef);
    yield* publishStatus(buildStatus(current, yield* readWorkSnapshot(holdsTurns(current))));
  });

  const recordAvailableRelease = Effect.fn("ServerUpdateDrain.recordAvailableRelease")(function* (
    version: string,
    downloaded: boolean,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* withStateLock(
      Ref.update(stateRef, (latest): DrainInternalState => {
        // A newer release may have come up while this one downloaded.
        if (
          downloaded &&
          latest.available !== null &&
          compareExactServiceVersions(latest.available.version, version) > 0
        ) {
          return latest;
        }
        const failures = new Map(latest.failures);
        if (downloaded && failures.get(version)?.step === "download") failures.delete(version);
        return {
          ...latest,
          available: {
            version,
            downloadedAt: downloaded
              ? nowIso
              : latest.available?.version === version
                ? latest.available.downloadedAt
                : null,
            waitingSince: latest.available?.waitingSince ?? nowIso,
            autoDrainAnchorAt: latest.available?.autoDrainAnchorAt ?? nowIso,
          },
          lastFailure: failures.get(version) ?? null,
          failures,
        };
      }),
    );
    yield* publishCurrent();
  });

  /**
   * Shows why a release cannot be installed. An older one that is already downloaded stays
   * available. One that would only refuse again is not offered.
   */
  const recordFailure = Effect.fn("ServerUpdateDrain.recordFailure")(function* (
    failure: InstallFailure,
    isOffered = true,
  ) {
    yield* withStateLock(
      Effect.gen(function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* Ref.update(stateRef, (latest) => {
          const { available } = latest;
          const offered = available ?? {
            version: failure.version,
            downloadedAt: null,
            waitingSince: nowIso,
            autoDrainAnchorAt: nowIso,
          };
          return {
            ...latest,
            available: isOffered || offered.version !== failure.version ? offered : null,
            ...withFailure(latest, failure),
          };
        });
      }),
    );
    yield* publishCurrent();
  });

  /** The running version, and the one that an undone update goes back to, are always kept. */
  const removeOldDownloads = Effect.fn("ServerUpdateDrain.removeOldDownloads")(
    function* (staged: string) {
      const { available, installingVersion } = yield* Ref.get(stateRef);
      // Another one that a client named may be installing by now.
      if (available?.version !== staged || (installingVersion ?? staged) !== staged) return;
      yield* SelfUpdate.pruneRuntimes({ baseDir: config.baseDir, managed: true, staged }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    },
    Effect.catchCause((cause) => Effect.logWarning("Could not remove old downloads", { cause })),
  );

  const ensureStaged = Effect.fn("ServerUpdateDrain.ensureStaged")(function* (version: string) {
    const current = yield* Ref.get(stateRef);
    if (current.available?.version === version && current.available.downloadedAt !== null) return;
    yield* selfUpdate.update({ targetVersion: version, stageOnly: true }).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const refusal = SelfUpdate.isPreflightBlocked(error.cause) ? error.cause : null;
          const refusesUntilRestart = refusal?.untilRestart === true;
          if (refusesUntilRestart) {
            // T3 Code's own update buttons then say why, too. Every client's config carries the list.
            yield* SubscriptionRef.update(refusedUpdates, (refusals) =>
              [
                ...refusals.filter(({ targetVersion }) => targetVersion !== version),
                { targetVersion: version, reason: error.reason },
              ].slice(-MAX_REFUSED_UPDATES),
            );
          }
          yield* recordFailure(
            {
              version,
              reason: error.reason,
              step: "download",
              // A failed download is worth trying at the next check. A refused one is deleted, so
              // the server would fetch it over and over for the same answer.
              retryAt: refusal === null ? nowMs : null,
            },
            !refusesUntilRestart,
          );
        }),
      ),
    );
    yield* recordAvailableRelease(version, true);
    yield* removeOldDownloads(version).pipe(Effect.forkIn(scope));
  });

  /** Downloads the newest known release, also when a newer one comes up meanwhile. */
  const stageAvailable: Effect.Effect<
    string | null,
    ServerSelfUpdateError | ServerUpdateDrainError
  > = Effect.gen(function* () {
    const { available } = yield* Ref.get(stateRef);
    if (available === null) return null;
    if (available.downloadedAt !== null) return available.version;
    yield* ensureStaged(available.version);
    return yield* stageAvailable;
  });

  const abortInstall: (input: {
    readonly targetVersion: string;
    readonly reason: string;
    readonly failureReason: string;
    readonly cause?: unknown;
  }) => Effect.Effect<void> = Effect.fn("ServerUpdateDrain.abortInstall")(function* (input) {
    yield* Effect.logWarning(input.reason, {
      targetVersion: input.targetVersion,
      ...(input.cause === undefined ? {} : { cause: input.cause }),
    });
    const recovered = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.installingVersion !== input.targetVersion) return null;
        yield* interruptOtherFiber(current.installWatchdogFiber);
        yield* interruptOtherFiber(current.drain?.deadlineFiber ?? null);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const next: DrainInternalState = {
          ...current,
          available:
            current.available === null ? null : { ...current.available, autoDrainAnchorAt: nowIso },
          drain: null,
          installingVersion: null,
          ...withFailure(current, {
            version: input.targetVersion,
            reason: input.failureReason,
            step: "install",
            retryAt:
              DateTime.toEpochMillis(yield* DateTime.now) +
              Duration.toMillis(FAILED_INSTALL_RETRY_BACKOFF),
          }),
          installWatchdogFiber: null,
        };
        yield* Ref.set(stateRef, next);
        yield* releaseHeldTurns;
        return next;
      }),
    );
    if (recovered === null) return;
    const snapshot = yield* readWorkSnapshot(false).pipe(
      Effect.orElseSucceed(() => EMPTY_WORK_SNAPSHOT),
    );
    yield* publishStatus(buildStatus(recovered, snapshot));
    yield* scheduleAutoDrainTimer();
  });

  const armInstallWatchdog = Effect.fn("ServerUpdateDrain.armInstallWatchdog")(function* (
    targetVersion: string,
  ) {
    const fiber = yield* Effect.interruptible(
      // Wait past online database copies while the launcher still marks this target pending.
      Effect.sleep(INSTALL_WATCHDOG_TIMEOUT).pipe(
        Effect.andThen(
          readLauncherUpdate().pipe(
            Effect.repeat({
              schedule: Schedule.spaced(INSTALL_WATCHDOG_TIMEOUT),
              while: (update) =>
                update?.targetVersion === targetVersion && update.status === "pending",
            }),
          ),
        ),
        Effect.timeoutOption(INSTALL_WATCHDOG_MAX_TIMEOUT),
        Effect.flatMap((outcome) => {
          const update = Option.getOrUndefined(outcome);
          const failureReason =
            update?.targetVersion === targetVersion && update.status !== "pending"
              ? launcherFailureReason(update.reason)
              : "the server was not restarted in time.";
          return selfUpdate.releaseHandoff.pipe(
            Effect.andThen(
              abortInstall({
                targetVersion,
                reason:
                  "Server update handoff timed out waiting for process restart; reopening admission gate.",
                failureReason,
              }),
            ),
          );
        }),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Server update install watchdog failed", { cause }),
      ),
      Effect.forkIn(scope),
    );
    yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        yield* interruptOtherFiber(current.installWatchdogFiber);
        if (current.installingVersion !== targetVersion) {
          yield* interruptOtherFiber(fiber);
          return;
        }
        yield* Ref.set(stateRef, { ...current, installWatchdogFiber: fiber });
      }),
    );
  });

  /**
   * Single install transition shared by idle auto-install, drain completion/deadline,
   * immediate drain start, and manual Install now. Runs in the service scope so a caller
   * disconnecting cannot interrupt handoff halfway, and always settles via `Effect.onExit`.
   */
  const startInstallLocked = Effect.fn("ServerUpdateDrain.startInstallLocked")(function* (input: {
    readonly current: DrainInternalState;
    readonly targetVersion: string;
    readonly snapshot: WorkSnapshot;
    readonly reason: string;
    /** The whole request, when a client named the version. */
    readonly request?: Parameters<SelfUpdate.ServerSelfUpdate["Service"]["update"]>;
  }) {
    yield* interruptOtherFiber(input.current.autoDrainFiber);
    yield* interruptOtherFiber(input.current.drain?.deadlineFiber ?? null);
    const next: DrainInternalState = {
      ...input.current,
      autoDrainFiber: null,
      drain: input.current.drain === null ? null : { ...input.current.drain, deadlineFiber: null },
      installingVersion: input.targetVersion,
    };
    yield* Ref.set(stateRef, next);
    yield* drainHold.holdUntil(yield* DateTime.now);
    const status = buildStatus(next, input.snapshot);
    yield* publishStatus(status);

    const installFiber = yield* Effect.interruptible(
      Effect.logInfo("Installing server update.", {
        currentVersion,
        targetVersion: input.targetVersion,
      }).pipe(
        Effect.andThen(
          selfUpdate.update(...(input.request ?? [{ targetVersion: input.targetVersion }])),
        ),
      ),
    ).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? armInstallWatchdog(input.targetVersion)
          : Ref.get(scopeClosingRef).pipe(
              Effect.flatMap((closing) =>
                closing && Cause.hasInterruptsOnly(exit.cause)
                  ? Effect.void
                  : abortInstall({
                      targetVersion: input.targetVersion,
                      reason: input.reason,
                      failureReason: extractFailureReason(exit.cause, input.reason),
                      cause: exit.cause,
                    }),
              ),
            ),
      ),
      Effect.forkIn(installScope),
    );
    return { status, installFiber };
  });

  const finishDrainAndInstall = Effect.fn("ServerUpdateDrain.finishDrainAndInstall")(function* (
    reason: "idle" | "deadline",
  ) {
    const started = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.installingVersion !== null || current.drain === null) return null;
        if (current.available === null) return null;
        const snapshot = yield* readWorkSnapshot(true);
        if (reason === "idle" && !isBlockingWorkEmpty(snapshot)) return null;
        return yield* startInstallLocked({
          current,
          targetVersion: current.available.version,
          snapshot,
          reason: `Failed to install server update after drain (${reason}).`,
        });
      }),
    );
    if (started === null) return;
    yield* Fiber.join(started.installFiber).pipe(Effect.ignoreCause);
  });

  const forkDeadlineTimer = Effect.fn("ServerUpdateDrain.forkDeadlineTimer")(function* (
    deadlineAtIso: string,
  ) {
    const deadlineMs = DateTime.toEpochMillis(DateTime.makeUnsafe(deadlineAtIso));
    return yield* Effect.interruptible(
      Effect.gen(function* () {
        const remainingMs = deadlineMs - DateTime.toEpochMillis(yield* DateTime.now);
        if (remainingMs > 0) {
          yield* Effect.sleep(Duration.millis(remainingMs));
        }
        yield* finishDrainAndInstall("deadline");
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Server update drain deadline handler failed", { cause }),
      ),
      Effect.forkIn(scope),
    );
  });

  const startDrainInternal = Effect.fn("ServerUpdateDrain.startDrainInternal")(function* (input: {
    readonly automatic: boolean;
    readonly idleOnly?: boolean | undefined;
  }) {
    const readSettings = settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ServerUpdateDrainError({
            operation: "start",
            reason: "Failed to read server settings.",
            cause,
          }),
      ),
    );
    const initialInternal = yield* Ref.get(stateRef);
    if (input.automatic && !(yield* readSettings).automaticServerUpdates) {
      return buildStatus(initialInternal, yield* readWorkSnapshot(holdsTurns(initialInternal)));
    }
    const stage = input.idleOnly
      ? Effect.void
      : stageAvailable.pipe(
          Effect.mapError((cause) =>
            cause._tag === "ServerUpdateDrainError"
              ? cause
              : new ServerUpdateDrainError({ operation: "start", reason: cause.reason, cause }),
          ),
        );
    const attempt = Effect.gen(function* () {
      yield* stage;
      // Read after the download, which can take long enough for either to change.
      const latestSettings = yield* readSettings;
      const limitMinutes = latestSettings.updateDrainLimitMinutes;
      return yield* withStateLock(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          const now = yield* DateTime.now;
          const { available } = current;
          if (available === null) {
            return yield* new ServerUpdateDrainError({
              operation: "start",
              reason: "No server update is available to install.",
            });
          }
          if (
            holdsTurns(current) ||
            (input.idleOnly && available.downloadedAt === null) ||
            (input.automatic &&
              (!latestSettings.automaticServerUpdates ||
                isAutomaticRetrySuppressed(
                  current,
                  available.version,
                  DateTime.toEpochMillis(now),
                )))
          ) {
            const snapshot = yield* readWorkSnapshot(holdsTurns(current));
            return { status: buildStatus(current, snapshot), installFiber: null };
          }
          // A newer release came up after the download: fetch that one and try again.
          if (available.downloadedAt === null) return null;
          const snapshot = yield* beginGateAndReadSnapshot(false);
          if (isBlockingWorkEmpty(snapshot)) {
            return yield* startInstallLocked({
              current,
              targetVersion: available.version,
              snapshot,
              reason: "The update could not be installed.",
            });
          }
          if (input.idleOnly) {
            yield* reopenGate;
            return { status: buildStatus(current, snapshot), installFiber: null };
          }
          yield* interruptOtherFiber(current.autoDrainFiber);
          const startedAt = DateTime.formatIso(now);
          const deadline = DateTime.add(now, { minutes: limitMinutes });
          yield* drainHold.holdUntil(deadline);
          const deadlineAt = DateTime.formatIso(deadline);
          const deadlineFiber = yield* forkDeadlineTimer(deadlineAt);
          const next: DrainInternalState = {
            ...current,
            autoDrainFiber: null,
            drain: {
              startedAt,
              deadlineAt,
              limitMinutes,
              automatic: input.automatic,
              runningTurns: snapshot.runningTurns,
              initialTotalCount: snapshot.runningTurns.length + snapshot.backgroundTasks.length,
              finished: [],
              deadlineFiber,
            },
          };
          yield* Ref.set(stateRef, next);
          const status = buildStatus(next, snapshot);
          yield* publishStatus(status);
          return { status, installFiber: null };
        }),
      );
    });
    let outcome = yield* attempt;
    while (outcome === null) outcome = yield* attempt;

    if (outcome.installFiber !== null) {
      yield* Fiber.join(outcome.installFiber).pipe(
        Effect.mapError(
          (cause) =>
            new ServerUpdateDrainError({
              operation: "start",
              reason: extractFailureReason(Cause.fail(cause), "The update could not be installed."),
              cause,
            }),
        ),
      );
    }

    return outcome.status;
  });

  const scheduleAutoDrainTimer = Effect.fn("ServerUpdateDrain.scheduleAutoDrainTimer")(
    function* () {
      const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      yield* withStateLock(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          yield* interruptOtherFiber(current.autoDrainFiber);
          if (
            !launcher.managed ||
            current.available === null ||
            current.available.downloadedAt === null ||
            current.drain !== null ||
            current.installingVersion !== null ||
            currentSettings === null ||
            !currentSettings.automaticServerUpdates ||
            currentSettings.automaticUpdateDrainAfterMinutes === null
          ) {
            yield* Ref.set(stateRef, { ...current, autoDrainFiber: null });
            return;
          }
          const failure = current.failures.get(current.available.version);
          if (failure?.retryAt === null) {
            yield* Ref.set(stateRef, { ...current, autoDrainFiber: null });
            return;
          }
          const targetMs = Math.max(
            DateTime.toEpochMillis(DateTime.makeUnsafe(current.available.autoDrainAnchorAt)) +
              currentSettings.automaticUpdateDrainAfterMinutes * 60_000,
            failure?.retryAt ?? 0,
          );
          const fiber = yield* Effect.interruptible(
            Effect.gen(function* () {
              const remainingMs = targetMs - DateTime.toEpochMillis(yield* DateTime.now);
              if (remainingMs > 0) {
                yield* Effect.sleep(Duration.millis(remainingMs));
              }
              const latestSettings = yield* settings.getSettings.pipe(
                Effect.orElseSucceed(() => null),
              );
              if (
                latestSettings === null ||
                !latestSettings.automaticServerUpdates ||
                latestSettings.automaticUpdateDrainAfterMinutes === null
              ) {
                return;
              }
              yield* startDrainInternal({ automatic: true });
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Automatic server update drain failed", { cause }),
            ),
            Effect.forkIn(scope),
          );
          yield* Ref.set(stateRef, { ...current, autoDrainFiber: fiber });
        }),
      );
    },
  );

  const stageAndMaybeInstall = Effect.fn("ServerUpdateDrain.stageAndMaybeInstall")(function* (
    targetVersion: string,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (isAutomaticRetrySuppressed(yield* Ref.get(stateRef), targetVersion, nowMs)) {
      yield* scheduleAutoDrainTimer();
      return;
    }
    yield* ensureStaged(targetVersion);
    const installed = yield* startDrainInternal({
      automatic: true,
      idleOnly: true,
    }).pipe(
      Effect.map((status) => status.phase === "installing"),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    if (!installed) {
      yield* scheduleAutoDrainTimer();
    }
  });

  const handleWorkChange = Effect.fn("ServerUpdateDrain.handleWorkChange")(function* () {
    const action = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.available === null && !holdsTurns(current)) return null;
        const snapshot = yield* readWorkSnapshot(holdsTurns(current));
        if (current.installingVersion !== null) {
          yield* publishStatus(buildStatus(current, snapshot));
          return null;
        }
        if (current.drain !== null) {
          const activeRunIds = new Set(snapshot.runningTurns.map((turn) => turn.runId));
          const alreadyFinished = new Set(current.drain.finished.map((item) => item.runId));
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const newlyFinished: Array<ServerUpdateDrainFinishedItem> = [];
          for (const turn of current.drain.runningTurns) {
            if (!activeRunIds.has(turn.runId) && !alreadyFinished.has(turn.runId)) {
              newlyFinished.push({
                runId: turn.runId,
                threadId: turn.threadId,
                threadTitle: turn.threadTitle,
                projectId: turn.projectId,
                projectTitle: turn.projectTitle,
                driver: turn.driver,
                model: turn.model,
                finishedAt: nowIso,
              });
            }
          }
          const next = {
            ...current,
            drain: {
              ...current.drain,
              runningTurns: snapshot.runningTurns,
              finished: [...current.drain.finished, ...newlyFinished],
            },
          };
          yield* Ref.set(stateRef, next);
          yield* publishStatus(buildStatus(next, snapshot));
          return isBlockingWorkEmpty(snapshot) ? ({ kind: "finish-drain" } as const) : null;
        }

        yield* publishStatus(buildStatus(current, snapshot));
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (
          current.available !== null &&
          current.available.downloadedAt !== null &&
          !isAutomaticRetrySuppressed(current, current.available.version, nowMs) &&
          isBlockingWorkEmpty(snapshot)
        ) {
          return { kind: "try-idle-install" } as const;
        }
        return null;
      }),
    );

    if (action?.kind === "finish-drain") {
      yield* finishDrainAndInstall("idle");
    } else if (action?.kind === "try-idle-install") {
      yield* startDrainInternal({ automatic: true, idleOnly: true }).pipe(Effect.ignoreCause);
    }
  });

  const cancelDrainInternal = Effect.fn("ServerUpdateDrain.cancelDrainInternal")(function* (
    onlyIfAutomatic: boolean,
  ) {
    const status = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (
          current.drain === null ||
          current.installingVersion !== null ||
          (onlyIfAutomatic && !current.drain.automatic)
        ) {
          const snapshot = yield* readWorkSnapshot(holdsTurns(current));
          return buildStatus(current, snapshot);
        }
        yield* interruptOtherFiber(current.drain.deadlineFiber);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const next: DrainInternalState = {
          ...current,
          drain: null,
          available:
            current.available === null ? null : { ...current.available, autoDrainAnchorAt: nowIso },
        };
        yield* Ref.set(stateRef, next);
        yield* releaseHeldTurns;
        const snapshot = yield* readWorkSnapshot(false);
        const built = buildStatus(next, snapshot);
        yield* publishStatus(built);
        return built;
      }),
    );
    yield* scheduleAutoDrainTimer();
    return status;
  });

  const handleSettingsChange = Effect.fn("ServerUpdateDrain.handleSettingsChange")(function* (
    nextSettings: ServerSettings,
  ) {
    if (!nextSettings.automaticServerUpdates) {
      // Turning automatic updates off cancels an in-flight automatic drain, leaving manual drains intact.
      yield* cancelDrainInternal(true);
    }
    yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (
          current.drain !== null &&
          current.installingVersion === null &&
          current.drain.limitMinutes !== nextSettings.updateDrainLimitMinutes
        ) {
          yield* interruptOtherFiber(current.drain.deadlineFiber);
          const deadline = DateTime.add(DateTime.makeUnsafe(current.drain.startedAt), {
            minutes: nextSettings.updateDrainLimitMinutes,
          });
          yield* drainHold.holdUntil(DateTime.toUtc(deadline));
          const deadlineAt = DateTime.formatIso(deadline);
          const deadlineFiber = yield* forkDeadlineTimer(deadlineAt);
          const next: DrainInternalState = {
            ...current,
            drain: {
              ...current.drain,
              limitMinutes: nextSettings.updateDrainLimitMinutes,
              deadlineAt,
              deadlineFiber,
            },
          };
          yield* Ref.set(stateRef, next);
          const snapshot = yield* readWorkSnapshot(true);
          yield* publishStatus(buildStatus(next, snapshot));
        }
      }),
    );
    const current = yield* Ref.get(stateRef);
    if (
      nextSettings.automaticServerUpdates &&
      current.available !== null &&
      current.drain === null &&
      current.installingVersion === null
    ) {
      yield* stageAndMaybeInstall(current.available.version);
      return;
    }
    yield* scheduleAutoDrainTimer();
  });

  const checkForNewRelease = Effect.fn("ServerUpdateDrain.checkForNewRelease")(function* () {
    if (!launcher.managed) return;
    const channel = cliReleaseChannelOf(currentVersion);
    // Preview builds are never offered as updates.
    if (channel === "preview") return;
    if (managedUpdateRefusal(policy.document, channel) !== undefined) return;
    const mirror = managedUpdateMirror(policy.document);
    const targetVersion = yield* (
      mirror === undefined ? resolveNewestVersion(channel) : resolveMirrorVersion(mirror, channel)
    ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    if (compareExactServiceVersions(targetVersion, currentVersion) <= 0) return;
    const current = yield* Ref.get(stateRef);
    if (current.installingVersion !== null) return;
    const launcherUpdate = yield* readLauncherUpdate();
    if (
      launcherUpdate?.targetVersion === targetVersion &&
      (launcherUpdate.status === "rolled-back" || launcherUpdate.status === "failed") &&
      !current.failures.has(targetVersion) &&
      (current.available?.version !== targetVersion || current.available.downloadedAt === null)
    ) {
      // It already failed to start here, so only a person tries it again.
      yield* recordFailure({
        version: targetVersion,
        reason: launcherFailureReason(launcherUpdate.reason),
        step: "install",
        retryAt: null,
      });
      return;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (isAutomaticRetrySuppressed(current, targetVersion, nowMs)) return;
    if (current.drain !== null) {
      // The drain installs this release instead, unless it cannot be downloaded.
      yield* ensureStaged(targetVersion);
      return;
    }
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (currentSettings === null || !currentSettings.automaticServerUpdates) {
      if (current.available?.version !== targetVersion) {
        yield* recordAvailableRelease(targetVersion, false);
      }
      return;
    }
    yield* stageAndMaybeInstall(targetVersion);
  });

  // Skip watchers and release polling altogether when this server cannot self-update.
  if (launcher.managed) {
    yield* forkParked(
      Stream.unwrap(
        events.latestApplicationSequence.pipe(
          Effect.map((afterSequence) =>
            // Filter before the live buffer so streaming message updates are never queued.
            events.streamProjectedApplicationEvents({
              afterSequence,
              filter: (stored) => "event" in stored && mayChangeWork(stored.event),
              project: ({ sequence }) => ({ sequence }),
            }),
          ),
        ),
      ).pipe(
        Stream.filterEffect(() =>
          Ref.get(stateRef).pipe(
            Effect.map((state) => state.available !== null || holdsTurns(state)),
          ),
        ),
        Stream.debounce(WORK_CHANGE_DEBOUNCE),
        Stream.mapEffect(() =>
          handleWorkChange().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Server update drain work watcher failed", { cause }),
            ),
          ),
        ),
        Stream.tapCause((cause) =>
          Effect.logWarning("Server update drain event stream failed", { cause }),
        ),
        Stream.retry(EVENT_STREAM_BACKOFF),
        Stream.runDrain,
      ),
    );

    yield* forkParked(
      Stream.unwrap(settings.subscribeChanges).pipe(
        Stream.mapEffect((nextSettings) =>
          handleSettingsChange(nextSettings).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Server update drain settings watcher failed", { cause }),
            ),
          ),
        ),
        Stream.runDrain,
      ),
    );

    yield* forkParked(
      Effect.sleep(FIRST_CHECK_DELAY).pipe(
        Effect.andThen(
          Effect.repeat(
            checkForNewRelease().pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Automatic update check failed", { cause }),
              ),
            ),
            Schedule.spaced(CHECK_INTERVAL),
          ),
        ),
      ),
    );
  }

  const getStatus = Effect.fn("ServerUpdateDrain.getStatus")(function* () {
    const internal = yield* Ref.get(stateRef);
    const snapshot = yield* readWorkSnapshot(holdsTurns(internal));
    return buildStatus(internal, snapshot);
  });

  const readSummary = Effect.fn("ServerUpdateDrain.readSummary")(function* () {
    const internal = yield* Ref.get(stateRef);
    if (!launcher.managed || (internal.available === null && !holdsTurns(internal))) {
      return summarizeStatus(buildStatus(internal, EMPTY_WORK_SNAPSHOT));
    }
    const snapshot = yield* readWorkSnapshot(holdsTurns(internal));
    return summarizeStatus(buildStatus(internal, snapshot));
  });

  const subscribeStatus: ServerUpdateDrain["Service"]["subscribeStatus"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(statusPubSub);
      const initial = yield* getStatus();
      return Stream.concat(Stream.succeed(initial), Stream.fromSubscription(subscription)).pipe(
        Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      );
    }),
  );

  const subscribeSummary: ServerUpdateDrain["Service"]["subscribeSummary"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(summaryPubSub);
      const initial = yield* readSummary();
      return Stream.concat(Stream.succeed(initial), Stream.fromSubscription(subscription)).pipe(
        Stream.changesWith(summariesEqual),
      );
    }),
  );

  const sendNow: ServerUpdateDrain["Service"]["sendNow"] = Effect.fn("ServerUpdateDrain.sendNow")(
    function* (threadId) {
      return yield* withStateLock(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (current.drain === null || current.installingVersion !== null) {
            return yield* new ServerUpdateDrainError({
              operation: "send",
              reason:
                current.installingVersion === null
                  ? "No update is holding this message."
                  : "The update is installing. The message starts on the new version.",
            });
          }
          const held = yield* readWorkSnapshot(true);
          yield* drainGate.sendNow(
            held.waiting
              .filter((item) => item.threadId === threadId && item.sending === "held")
              .map((item) => item.runId),
          );
          yield* outbox.notifyAvailable(["turns"], 64);
          const snapshot = yield* readWorkSnapshot(true);
          const next = {
            ...current,
            drain: { ...current.drain, runningTurns: snapshot.runningTurns },
          };
          yield* Ref.set(stateRef, next);
          const status = buildStatus(next, snapshot);
          yield* publishStatus(status);
          return status;
        }),
      );
    },
  );

  const beginInstallLocked = Effect.fn("ServerUpdateDrain.beginInstallLocked")(function* (
    current: DrainInternalState,
    targetVersion: string,
    request?: Parameters<SelfUpdate.ServerSelfUpdate["Service"]["update"]>,
  ) {
    // Close admission before preflight so no new turn slips in while the runtime is validated.
    const snapshot = yield* beginGateAndReadSnapshot(current.drain !== null);
    return yield* startInstallLocked({
      current,
      targetVersion,
      snapshot,
      reason: "The update could not be installed.",
      ...(request === undefined ? {} : { request }),
    });
  });

  const installNow = Effect.fn("ServerUpdateDrain.installNow")(function* () {
    const attempt = Effect.gen(function* () {
      // Download while turns still start; only the install itself has to hold them.
      yield* stageAvailable;
      return yield* withStateLock(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (current.available === null || current.installingVersion !== null) {
            return yield* new ServerUpdateDrainError({
              operation: "install",
              reason:
                current.available === null
                  ? "No server update is available to install."
                  : "A server update is already installing.",
            });
          }
          if (current.available.downloadedAt === null) return null;
          return yield* beginInstallLocked(current, current.available.version);
        }),
      );
    });
    let started = yield* attempt;
    while (started === null) started = yield* attempt;
    return yield* Fiber.join(started.installFiber);
  });

  const update: ServerUpdateDrain["Service"]["update"] = Effect.fn("ServerUpdateDrain.update")(
    function* (input, reportProgress, onHandoffAccepted) {
      if (config.mode === "desktop" || !launcher.managed || input.stageOnly === true) {
        return yield* selfUpdate.update(input, reportProgress, onHandoffAccepted);
      }
      yield* selfUpdate.update({ ...input, stageOnly: true }, reportProgress);
      const started = yield* withStateLock(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (current.installingVersion !== null) {
            return yield* new ServerSelfUpdateError({
              reason: "A server update is already in progress.",
            });
          }
          return yield* beginInstallLocked(current, input.targetVersion, [
            input,
            reportProgress,
            onHandoffAccepted,
          ]).pipe(
            Effect.mapError((cause) => new ServerSelfUpdateError({ reason: cause.reason, cause })),
          );
        }),
      );
      return yield* Fiber.join(started.installFiber);
    },
  );

  return ServerUpdateDrain.of({
    getStatus: getStatus(),
    subscribeStatus,
    subscribeSummary,
    startDrain: startDrainInternal({ automatic: false }),
    cancelDrain: cancelDrainInternal(false),
    sendNow,
    installNow: installNow(),
    update,
  });
});

export const layer = Layer.effect(ServerUpdateDrain, make).pipe(Layer.provide(ProcessRunner.layer));
