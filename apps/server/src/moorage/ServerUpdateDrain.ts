import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerSelfUpdateError,
  type ServerSelfUpdateResult,
  type ServerUpdateBlockerTask,
  type ServerUpdateBlockerTurn,
  ServerUpdateDrainError,
  type ServerUpdateDrainFinishedItem,
  type ServerUpdateDrainState,
  type ServerUpdateDrainWaitingItem,
  type ServerUpdateInstallNowInput,
  type ServerUpdateNonBlockingWatch,
  type ServerUpdateStartDrainInput,
  type ServerUpdateStatus,
  ThreadId,
  type MessageId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import { resolveNewestVersion } from "../cli/update.ts";
import * as SelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  parseServiceState,
  SERVICE_STATE_FILE,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as UpdateDrainGate from "../orchestration-v2/UpdateDrainGate.ts";
import * as UpdateDrainHeldStore from "../orchestration-v2/UpdateDrainHeldStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

const FIRST_CHECK_DELAY = Duration.minutes(1);
const CHECK_INTERVAL = Duration.minutes(10);
const EVENT_STREAM_BACKOFF = Schedule.exponential("2 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(2))),
  ),
);

const WORK_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "provider-thread.updated",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.metadata-updated",
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.deleted",
]);

interface StagedRelease {
  readonly version: string;
  readonly downloadedAt: string;
  readonly waitingSince: string;
  readonly autoDrainAnchorAt: string;
}

interface ActiveDrain {
  readonly targetVersion: string;
  readonly startedAt: string;
  readonly deadlineAt: string;
  readonly limitMinutes: number;
  readonly automatic: boolean;
  readonly initialTurnsByRunId: ReadonlyMap<RunId, ServerUpdateBlockerTurn>;
  readonly initialTotalCount: number;
  readonly finished: ReadonlyArray<ServerUpdateDrainFinishedItem>;
  readonly deadlineFiber: Fiber.Fiber<void, never> | null;
}

interface DrainInternalState {
  readonly staged: StagedRelease | null;
  readonly drain: ActiveDrain | null;
  readonly installing: boolean;
  readonly autoDrainFiber: Fiber.Fiber<void, never> | null;
}

const INITIAL_INTERNAL_STATE: DrainInternalState = {
  staged: null,
  drain: null,
  installing: false,
  autoDrainFiber: null,
};

interface WorkSnapshot {
  readonly runningTurns: ReadonlyArray<ServerUpdateBlockerTurn>;
  readonly backgroundTasks: ReadonlyArray<ServerUpdateBlockerTask>;
  readonly nonBlockingWatches: ReadonlyArray<ServerUpdateNonBlockingWatch>;
  readonly waiting: ReadonlyArray<ServerUpdateDrainWaitingItem>;
}

const isBlockingWorkEmpty = (snapshot: WorkSnapshot): boolean =>
  snapshot.runningTurns.length === 0 && snapshot.backgroundTasks.length === 0;

export class ServerUpdateDrain extends Context.Service<
  ServerUpdateDrain,
  {
    readonly getStatus: Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly subscribeStatus: Stream.Stream<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly startDrain: (
      input?: ServerUpdateStartDrainInput,
    ) => Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly cancelDrain: Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly installNow: (
      input?: ServerUpdateInstallNowInput,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerUpdateDrainError | ServerSelfUpdateError>;
  }
>()("t3/moorage/ServerUpdateDrain") {}

const make = Effect.gen(function* () {
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const selfUpdate = yield* SelfUpdate.ServerSelfUpdate;
  const settings = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const httpClient = yield* HttpClient.HttpClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
  const drainHeldStore = yield* UpdateDrainHeldStore.UpdateDrainHeldStore;
  const scope = yield* Effect.scope;

  const currentVersion = packageJson.version;
  const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
  const stateRef = yield* Ref.make<DrainInternalState>(INITIAL_INTERNAL_STATE);
  const stateLock = yield* Semaphore.make(1);
  const statusPubSub = yield* PubSub.sliding<ServerUpdateStatus>(16);

  const readWorkSnapshot = Effect.fn("ServerUpdateDrain.readWorkSnapshot")(function* (
    draining: boolean,
  ) {
    const [runRows, taskRows, watchRows] = yield* Effect.all([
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
            THEN json_extract(msg.payload_json, '$.scheduledTaskId') END AS messageScheduledTaskId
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
      sql<{
        readonly threadId: string;
        readonly threadTitle: string;
        readonly projectId: string;
        readonly projectTitle: string;
        readonly taskId: string | null;
        readonly kind: string;
        readonly label: string | null;
        readonly description: string | null;
        readonly startedAt: string | null;
      }>`
        SELECT
          provider_thread.thread_id AS threadId,
          COALESCE(thread.title, '') AS threadTitle,
          COALESCE(thread.project_id, '') AS projectId,
          COALESCE(project.title, '') AS projectTitle,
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
        WHERE (CASE WHEN json_valid(provider_thread.payload_json)
               THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
               ELSE 0 END)
          AND thread.deleted_at IS NULL
          AND (
            json_extract(task.value, '$.awaited') = 1
            OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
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
        FROM orchestration_v2_projection_threads AS thread
          INDEXED BY orchestration_v2_projection_threads_pull_requests_idx
        LEFT JOIN projection_projects AS project
          ON project.project_id = thread.project_id
        JOIN json_each(
          CASE WHEN json_valid(thread.payload_json) THEN thread.payload_json ELSE '{}' END,
          '$.pullRequests'
        ) AS link
        WHERE thread.deleted_at IS NULL
          AND thread.archived_at IS NULL
          AND (CASE WHEN json_valid(thread.payload_json)
               THEN json_type(thread.payload_json, '$.pullRequests[0]')
               END) IS NOT NULL
          AND json_type(link.value, '$.watch') = 'object'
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
      const isRunning = draining
        ? row.status === "preparing" ||
          row.status === "running" ||
          (row.status === "starting" && row.startedAt !== null)
        : row.status === "preparing" || row.status === "starting" || row.status === "running";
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
          startedAt: row.startedAt ?? row.requestedAt,
        });
        continue;
      }
      if (!draining) continue;
      const isWaiting =
        (row.status === "starting" && row.startedAt === null) ||
        (row.status === "queued" && row.queueHeld !== 1);
      if (!isWaiting) continue;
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
        queuedAt: row.requestedAt,
      });
    }

    const backgroundTasks: Array<ServerUpdateBlockerTask> = taskRows.map((row, index) => {
      const label = row.label ?? row.description ?? undefined;
      return {
        taskId: row.taskId ?? `${row.threadId}:task:${index}`,
        kind: row.kind,
        ...(label === undefined ? {} : { label }),
        threadId: ThreadId.make(row.threadId),
        threadTitle: row.threadTitle,
        projectId: ProjectId.make(row.projectId),
        projectTitle: row.projectTitle,
        startedAt: row.startedAt,
      };
    });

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
    const phase: ServerUpdateStatus["phase"] = internal.installing
      ? "installing"
      : internal.drain !== null
        ? "draining"
        : internal.staged !== null
          ? "waiting"
          : "idle";
    const drain: ServerUpdateDrainState | null =
      internal.drain === null
        ? null
        : {
            targetVersion: internal.drain.targetVersion,
            startedAt: internal.drain.startedAt,
            deadlineAt: internal.drain.deadlineAt,
            limitMinutes: internal.drain.limitMinutes,
            automatic: internal.drain.automatic,
            initialTotalCount: internal.drain.initialTotalCount,
            waiting: snapshot.waiting,
            finished: internal.drain.finished,
          };
    return {
      currentVersion,
      managed: launcher.managed,
      phase,
      availableVersion: internal.drain?.targetVersion ?? internal.staged?.version ?? null,
      downloadedAt: internal.staged?.downloadedAt ?? null,
      waitingSince: internal.staged?.waitingSince ?? null,
      runningTurns: snapshot.runningTurns,
      backgroundTasks: snapshot.backgroundTasks,
      nonBlockingWatches: snapshot.nonBlockingWatches,
      drain,
    };
  };

  const readStatusWithState = Effect.fn("ServerUpdateDrain.readStatusWithState")(function* () {
    const internal = yield* Ref.get(stateRef);
    const snapshot = yield* readWorkSnapshot(internal.drain !== null);
    return { internal, snapshot, status: buildStatus(internal, snapshot) };
  });

  const publishStatus = Effect.fn("ServerUpdateDrain.publishStatus")(function* (
    status: ServerUpdateStatus,
  ) {
    yield* PubSub.publish(statusPubSub, status);
  });

  const alreadyFailed = (version: string) =>
    fs.readFileString(statePath).pipe(
      Effect.map((text) => parseServiceState(text)?.update),
      Effect.map(
        (update) =>
          update?.targetVersion === version &&
          (update.status === "rolled-back" || update.status === "failed"),
      ),
      Effect.orElseSucceed(() => false),
    );

  const interruptFiber = (fiber: Fiber.Fiber<void, never> | null) =>
    fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

  const performInstall = Effect.fn("ServerUpdateDrain.performInstall")(function* (input: {
    readonly targetVersion: string;
    readonly useStaged: boolean;
    readonly persistHeldRuns: boolean;
    readonly waitingRunIds: ReadonlyArray<RunId>;
  }) {
    if (input.persistHeldRuns && input.waitingRunIds.length > 0) {
      yield* drainHeldStore.write(input.waitingRunIds);
    } else if (!input.persistHeldRuns) {
      yield* drainHeldStore.clear;
    }
    yield* Effect.logInfo("Installing server update.", {
      currentVersion,
      targetVersion: input.targetVersion,
      heldRunCount: input.persistHeldRuns ? input.waitingRunIds.length : 0,
    });
    return input.useStaged
      ? yield* selfUpdate.installStaged(input.targetVersion)
      : yield* selfUpdate.update({ targetVersion: input.targetVersion });
  });

  /**
   * Finishes an active drain (when running work empties or the time limit fires)
   * and hands off to the service launcher, preserving drain-held runs for auto-start.
   */
  const finishDrainAndInstall = Effect.fn("ServerUpdateDrain.finishDrainAndInstall")(function* (
    reason: "idle" | "deadline",
  ) {
    const planned = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.installing || current.drain === null) return null;
        const snapshot = yield* readWorkSnapshot(true);
        if (reason === "idle" && !isBlockingWorkEmpty(snapshot)) return null;
        const next: DrainInternalState = {
          ...current,
          installing: true,
        };
        yield* Ref.set(stateRef, next);
        yield* publishStatus(buildStatus(next, snapshot));
        return {
          targetVersion: current.drain.targetVersion,
          waitingRunIds: snapshot.waiting.map((item) => item.runId),
          deadlineFiber: reason === "idle" ? current.drain.deadlineFiber : null,
        };
      }),
    );
    if (planned === null) return;
    yield* interruptFiber(planned.deadlineFiber);
    yield* performInstall({
      targetVersion: planned.targetVersion,
      useStaged: true,
      persistHeldRuns: true,
      waitingRunIds: planned.waitingRunIds,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Failed to install server update after drain.", {
            targetVersion: planned.targetVersion,
            reason,
            cause,
          });
          const recovered = yield* stateLock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(stateRef);
              const next: DrainInternalState = {
                ...current,
                drain: null,
                installing: false,
              };
              yield* Ref.set(stateRef, next);
              return next;
            }),
          );
          yield* drainHeldStore.clear;
          yield* drainGate.endDrain;
          yield* outbox.notifyAvailable(["turns"], 64);
          const snapshot = yield* readWorkSnapshot(false).pipe(
            Effect.orElseSucceed((): WorkSnapshot => ({
              runningTurns: [],
              backgroundTasks: [],
              nonBlockingWatches: [],
              waiting: [],
            })),
          );
          yield* publishStatus(buildStatus(recovered, snapshot));
        }),
      ),
    );
  });

  const forkDeadlineTimer = Effect.fn("ServerUpdateDrain.forkDeadlineTimer")(function* (
    deadlineAtIso: string,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const deadlineMs = DateTime.toEpochMillis(DateTime.makeUnsafe(deadlineAtIso));
    const delayMs = Math.max(0, deadlineMs - nowMs);
    return yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(finishDrainAndInstall("deadline")),
      Effect.catchCause((cause) =>
        Effect.logWarning("Server update drain deadline handler failed", { cause }),
      ),
      Effect.forkIn(scope),
    );
  });

  const startDrainInternal = Effect.fn("ServerUpdateDrain.startDrainInternal")(function* (input: {
    readonly targetVersion?: string | undefined;
    readonly limitMinutes?: number | undefined;
    readonly automatic: boolean;
  }) {
    const currentSettings = yield* settings.getSettings.pipe(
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
    const resolvedVersion =
      input.targetVersion?.trim() ||
      initialInternal.drain?.targetVersion ||
      initialInternal.staged?.version;
    if (!resolvedVersion) {
      return yield* new ServerUpdateDrainError({
        operation: "start",
        reason: "No server update is available to install.",
      });
    }
    // Stage before holding new turns if a specific version was requested before background staging ran.
    if (initialInternal.staged?.version !== resolvedVersion) {
      yield* selfUpdate.update({ targetVersion: resolvedVersion, stageOnly: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ServerUpdateDrainError({
              operation: "start",
              reason: cause.message,
              cause,
            }),
        ),
      );
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* stateLock.withPermits(1)(
        Ref.update(stateRef, (current) => ({
          ...current,
          staged: {
            version: resolvedVersion,
            downloadedAt: nowIso,
            waitingSince: current.staged?.waitingSince ?? nowIso,
            autoDrainAnchorAt: current.staged?.autoDrainAnchorAt ?? nowIso,
          },
        })),
      );
    }

    const limitMinutes = input.limitMinutes ?? currentSettings.updateDrainLimitMinutes;
    const outcome = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.installing) {
          const snapshot = yield* readWorkSnapshot(current.drain !== null);
          return {
            installImmediately: false as const,
            status: buildStatus(current, snapshot),
            waitingRunIds: [] as ReadonlyArray<RunId>,
          };
        }
        if (current.drain !== null) {
          const snapshot = yield* readWorkSnapshot(true);
          return {
            installImmediately: false as const,
            status: buildStatus(current, snapshot),
            waitingRunIds: [] as ReadonlyArray<RunId>,
          };
        }
        // Skip interrupting autoDrainFiber when this call was triggered by that fiber itself.
        if (!input.automatic) {
          yield* interruptFiber(current.autoDrainFiber);
        }
        // Flip the admission gate in one atomic step and wait for any in-flight starting->running commit.
        yield* drainGate.beginDrain;
        const snapshot = yield* readWorkSnapshot(true);
        const now = yield* DateTime.now;
        const startedAt = DateTime.formatIso(now);
        const deadlineAt = DateTime.formatIso(DateTime.add(now, { minutes: limitMinutes }));
        const initialTurnsByRunId = new Map(
          snapshot.runningTurns.map((turn) => [turn.runId, turn] as const),
        );
        const initialTotalCount = snapshot.runningTurns.length + snapshot.backgroundTasks.length;

        if (initialTotalCount === 0) {
          const next: DrainInternalState = {
            ...current,
            autoDrainFiber: null,
            drain: {
              targetVersion: resolvedVersion,
              startedAt,
              deadlineAt,
              limitMinutes,
              automatic: input.automatic,
              initialTurnsByRunId,
              initialTotalCount: 0,
              finished: [],
              deadlineFiber: null,
            },
            installing: true,
          };
          yield* Ref.set(stateRef, next);
          const status = buildStatus(next, snapshot);
          yield* publishStatus(status);
          return {
            installImmediately: true as const,
            status,
            waitingRunIds: snapshot.waiting.map((item) => item.runId),
          };
        }

        const deadlineFiber = yield* forkDeadlineTimer(deadlineAt);
        const next: DrainInternalState = {
          ...current,
          autoDrainFiber: null,
          drain: {
            targetVersion: resolvedVersion,
            startedAt,
            deadlineAt,
            limitMinutes,
            automatic: input.automatic,
            initialTurnsByRunId,
            initialTotalCount,
            finished: [],
            deadlineFiber,
          },
        };
        yield* Ref.set(stateRef, next);
        const status = buildStatus(next, snapshot);
        yield* publishStatus(status);
        return {
          installImmediately: false as const,
          status,
          waitingRunIds: [] as ReadonlyArray<RunId>,
        };
      }),
    );

    if (outcome.installImmediately) {
      yield* performInstall({
        targetVersion: resolvedVersion,
        useStaged: true,
        persistHeldRuns: true,
        waitingRunIds: outcome.waitingRunIds,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* stateLock.withPermits(1)(
              Ref.update(stateRef, (current) => ({
                ...current,
                drain: null,
                installing: false,
              })),
            );
            yield* drainHeldStore.clear;
            yield* drainGate.endDrain;
            yield* outbox.notifyAvailable(["turns"], 64);
            return yield* new ServerUpdateDrainError({
              operation: "start",
              reason: "Failed to install the server update.",
              cause,
            });
          }),
        ),
      );
    }

    return outcome.status;
  });

  const scheduleAutoDrainTimer = Effect.fn("ServerUpdateDrain.scheduleAutoDrainTimer")(
    function* () {
      const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          yield* interruptFiber(current.autoDrainFiber);
          if (
            !launcher.managed ||
            current.staged === null ||
            current.drain !== null ||
            current.installing ||
            currentSettings === null ||
            !currentSettings.automaticServerUpdates ||
            currentSettings.automaticUpdateDrainAfterMinutes === null
          ) {
            yield* Ref.set(stateRef, { ...current, autoDrainFiber: null });
            return;
          }
          const anchorMs = DateTime.toEpochMillis(
            DateTime.makeUnsafe(current.staged.autoDrainAnchorAt),
          );
          const targetMs = anchorMs + currentSettings.automaticUpdateDrainAfterMinutes * 60_000;
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const delayMs = Math.max(0, targetMs - nowMs);
          const targetVersion = current.staged.version;
          const trigger = Effect.gen(function* () {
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
            yield* startDrainInternal({ targetVersion, automatic: true });
          });
          const fiber = yield* (
            delayMs > 0
              ? Effect.sleep(Duration.millis(delayMs)).pipe(Effect.andThen(trigger))
              : trigger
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

  /**
   * Attempts an immediate automatic install when idle, using the drain gate to prevent
   * any new turn from slipping in between the idle check and launcher handoff.
   */
  const tryInstallIdle = Effect.fn("ServerUpdateDrain.tryInstallIdle")(function* (
    targetVersion: string,
  ) {
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (currentSettings === null || !currentSettings.automaticServerUpdates) return false;

    const decision = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.installing || current.drain !== null) return null;
        if (current.staged?.version !== targetVersion) return null;
        yield* drainGate.beginDrain;
        const snapshot = yield* readWorkSnapshot(true);
        if (!isBlockingWorkEmpty(snapshot)) {
          yield* drainGate.endDrain;
          yield* outbox.notifyAvailable(["turns"], 64);
          return null;
        }
        yield* interruptFiber(current.autoDrainFiber);
        const next: DrainInternalState = {
          ...current,
          autoDrainFiber: null,
          installing: true,
        };
        yield* Ref.set(stateRef, next);
        yield* publishStatus(buildStatus(next, snapshot));
        return { waitingRunIds: snapshot.waiting.map((item) => item.runId) };
      }),
    );
    if (decision === null) return false;

    const installed = yield* performInstall({
      targetVersion,
      useStaged: true,
      persistHeldRuns: decision.waitingRunIds.length > 0,
      waitingRunIds: decision.waitingRunIds,
    }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Automatic idle server update install failed", {
            targetVersion,
            cause,
          });
          const recovered = yield* stateLock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(stateRef);
              const next: DrainInternalState = { ...current, installing: false };
              yield* Ref.set(stateRef, next);
              return next;
            }),
          );
          yield* drainHeldStore.clear;
          yield* drainGate.endDrain;
          yield* outbox.notifyAvailable(["turns"], 64);
          const snapshot = yield* readWorkSnapshot(false).pipe(
            Effect.orElseSucceed((): WorkSnapshot => ({
              runningTurns: [],
              backgroundTasks: [],
              nonBlockingWatches: [],
              waiting: [],
            })),
          );
          yield* publishStatus(buildStatus(recovered, snapshot));
          return false;
        }),
      ),
    );
    if (!installed) {
      yield* scheduleAutoDrainTimer();
    }
    return installed;
  });

  const handleWorkChange = Effect.fn("ServerUpdateDrain.handleWorkChange")(function* () {
    const action = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        const snapshot = yield* readWorkSnapshot(current.drain !== null);
        if (current.drain !== null && !current.installing) {
          const activeRunIds = new Set(snapshot.runningTurns.map((turn) => turn.runId));
          const alreadyFinished = new Set(current.drain.finished.map((item) => item.runId));
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const newlyFinished: Array<ServerUpdateDrainFinishedItem> = [];
          for (const [runId, turn] of current.drain.initialTurnsByRunId) {
            if (!activeRunIds.has(runId) && !alreadyFinished.has(runId)) {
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
          const updatedDrain =
            newlyFinished.length === 0
              ? current.drain
              : {
                  ...current.drain,
                  finished: [...current.drain.finished, ...newlyFinished],
                };
          const next =
            updatedDrain === current.drain ? current : { ...current, drain: updatedDrain };
          if (next !== current) {
            yield* Ref.set(stateRef, next);
          }
          const status = buildStatus(next, snapshot);
          yield* publishStatus(status);
          return isBlockingWorkEmpty(snapshot) ? ({ kind: "finish-drain" } as const) : null;
        }

        const status = buildStatus(current, snapshot);
        yield* publishStatus(status);
        if (current.staged !== null && !current.installing && isBlockingWorkEmpty(snapshot)) {
          return { kind: "try-idle-install", targetVersion: current.staged.version } as const;
        }
        return null;
      }),
    );

    if (action?.kind === "finish-drain") {
      yield* finishDrainAndInstall("idle");
    } else if (action?.kind === "try-idle-install") {
      yield* tryInstallIdle(action.targetVersion);
    }
  });

  const handleSettingsChange = Effect.fn("ServerUpdateDrain.handleSettingsChange")(function* (
    nextSettings: Settings.ServerSettingsService["Service"]["getSettings"] extends Effect.Effect<
      infer S,
      infer _E,
      infer _R
    >
      ? S
      : never,
  ) {
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (
          current.drain !== null &&
          !current.installing &&
          current.drain.limitMinutes !== nextSettings.updateDrainLimitMinutes
        ) {
          yield* interruptFiber(current.drain.deadlineFiber);
          const startedAt = DateTime.makeUnsafe(current.drain.startedAt);
          const deadlineAt = DateTime.formatIso(
            DateTime.add(startedAt, { minutes: nextSettings.updateDrainLimitMinutes }),
          );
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
    yield* scheduleAutoDrainTimer();
    const current = yield* Ref.get(stateRef);
    if (
      nextSettings.automaticServerUpdates &&
      current.staged !== null &&
      current.drain === null &&
      !current.installing
    ) {
      yield* tryInstallIdle(current.staged.version);
    }
  });

  const checkForNewRelease = Effect.fn("ServerUpdateDrain.checkForNewRelease")(function* () {
    if (!launcher.managed) return;
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (currentSettings === null || !currentSettings.automaticServerUpdates) return;
    const targetVersion = yield* resolveNewestVersion(cliReleaseChannelOf(currentVersion)).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    if (compareExactServiceVersions(targetVersion, currentVersion) <= 0) return;
    if (yield* alreadyFailed(targetVersion)) return;

    const current = yield* Ref.get(stateRef);
    if (current.installing) return;
    if (current.staged?.version !== targetVersion) {
      yield* selfUpdate.update({ targetVersion, stageOnly: true });
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const updated = yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* Ref.get(stateRef);
          const next: DrainInternalState = {
            ...latest,
            staged: {
              version: targetVersion,
              downloadedAt: nowIso,
              waitingSince: latest.staged?.waitingSince ?? nowIso,
              autoDrainAnchorAt: latest.staged?.autoDrainAnchorAt ?? nowIso,
            },
          };
          yield* Ref.set(stateRef, next);
          return next;
        }),
      );
      const snapshot = yield* readWorkSnapshot(updated.drain !== null);
      yield* publishStatus(buildStatus(updated, snapshot));
    }

    const installed = yield* tryInstallIdle(targetVersion);
    if (!installed) {
      yield* scheduleAutoDrainTimer();
    }
  });

  // React to work changes as soon as runs or background tasks start/stop.
  yield* forkParked(
    Stream.unwrap(
      events.latestApplicationSequence.pipe(
        Effect.map((afterSequence) =>
          events
            .streamApplicationEvents({ afterSequence })
            .pipe(
              Stream.filter((stored) => "event" in stored && WORK_EVENTS.has(stored.event.type)),
            ),
        ),
      ),
    ).pipe(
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

  // React to settings changes (automatic updates toggle, wait delay, drain limit).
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

  // Periodically check and stage new releases when managed by the launcher.
  if (launcher.managed) {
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
    return (yield* readStatusWithState()).status;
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

  const startDrain: ServerUpdateDrain["Service"]["startDrain"] = Effect.fn(
    "ServerUpdateDrain.startDrain",
  )(function* (input) {
    return yield* startDrainInternal({
      ...(input?.targetVersion === undefined ? {} : { targetVersion: input.targetVersion }),
      ...(input?.limitMinutes === undefined ? {} : { limitMinutes: input.limitMinutes }),
      automatic: false,
    });
  });

  const cancelDrain = Effect.fn("ServerUpdateDrain.cancelDrain")(function* () {
    const status = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.drain === null || current.installing) {
          const snapshot = yield* readWorkSnapshot(current.drain !== null);
          return buildStatus(current, snapshot);
        }
        yield* interruptFiber(current.drain.deadlineFiber);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const next: DrainInternalState = {
          ...current,
          drain: null,
          staged:
            current.staged === null
              ? null
              : {
                  ...current.staged,
                  autoDrainAnchorAt: nowIso,
                },
        };
        yield* Ref.set(stateRef, next);
        yield* drainGate.endDrain;
        yield* outbox.notifyAvailable(["turns"], 64);
        const snapshot = yield* readWorkSnapshot(false);
        const built = buildStatus(next, snapshot);
        yield* publishStatus(built);
        return built;
      }),
    );
    yield* scheduleAutoDrainTimer();
    return status;
  });

  const installNow: ServerUpdateDrain["Service"]["installNow"] = Effect.fn(
    "ServerUpdateDrain.installNow",
  )(function* (input) {
    const planned = yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        const targetVersion =
          input?.targetVersion?.trim() || current.drain?.targetVersion || current.staged?.version;
        if (!targetVersion) {
          return yield* new ServerUpdateDrainError({
            operation: "install",
            reason: "No server update version is available to install.",
          });
        }
        if (current.installing) {
          return yield* new ServerUpdateDrainError({
            operation: "install",
            reason: "A server update is already installing.",
          });
        }
        const wasDraining = current.drain !== null;
        yield* interruptFiber(current.autoDrainFiber);
        yield* interruptFiber(current.drain?.deadlineFiber ?? null);
        const snapshot = yield* readWorkSnapshot(wasDraining);
        const next: DrainInternalState = {
          ...current,
          autoDrainFiber: null,
          installing: true,
        };
        yield* Ref.set(stateRef, next);
        yield* publishStatus(buildStatus(next, snapshot));
        return {
          targetVersion,
          useStaged: current.staged?.version === targetVersion,
          wasDraining,
          waitingRunIds: snapshot.waiting.map((item) => item.runId),
        };
      }),
    );

    return yield* performInstall({
      targetVersion: planned.targetVersion,
      useStaged: planned.useStaged,
      persistHeldRuns: planned.wasDraining,
      waitingRunIds: planned.waitingRunIds,
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          const recovered = yield* stateLock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(stateRef);
              const next: DrainInternalState = {
                ...current,
                drain: null,
                installing: false,
              };
              yield* Ref.set(stateRef, next);
              return next;
            }),
          );
          if (planned.wasDraining) {
            yield* drainHeldStore.clear;
            yield* drainGate.endDrain;
            yield* outbox.notifyAvailable(["turns"], 64);
          }
          const snapshot = yield* readWorkSnapshot(false).pipe(
            Effect.orElseSucceed((): WorkSnapshot => ({
              runningTurns: [],
              backgroundTasks: [],
              nonBlockingWatches: [],
              waiting: [],
            })),
          );
          yield* publishStatus(buildStatus(recovered, snapshot));
          yield* scheduleAutoDrainTimer();
        }),
      ),
    );
  });

  return ServerUpdateDrain.of({
    getStatus: getStatus(),
    subscribeStatus,
    startDrain,
    cancelDrain: cancelDrain(),
    installNow,
  });
});

export const layer = Layer.effect(ServerUpdateDrain, make);
