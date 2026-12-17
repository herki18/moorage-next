import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerSelfUpdateError,
  type ServerSelfUpdateResult,
  type ServerSettings,
  type ServerUpdateBlockerTask,
  type ServerUpdateBlockerTurn,
  ServerUpdateDrainError,
  type ServerUpdateDrainFinishedItem,
  type ServerUpdateDrainWaitingItem,
  type ServerUpdateInstallNowInput,
  type ServerUpdateNonBlockingWatch,
  type ServerUpdateStartDrainInput,
  type ServerUpdateStatus,
  type ServerUpdateSummary,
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
import * as Exit from "effect/Exit";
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
import {
  hasPendingBackgroundTasksArraySql,
  pendingBackgroundTaskJsonSql,
} from "../background/KeepAwake.ts";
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
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

const FIRST_CHECK_DELAY = Duration.minutes(1);
const CHECK_INTERVAL = Duration.minutes(10);
const WORK_CHANGE_DEBOUNCE = Duration.millis(150);
const INSTALL_WATCHDOG_TIMEOUT = Duration.minutes(3);
const INSTALL_WATCHDOG_MAX_TIMEOUT = Duration.minutes(30);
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

interface AvailableRelease {
  readonly version: string;
  readonly downloadedAt: string | null;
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
  readonly available: AvailableRelease | null;
  readonly drain: ActiveDrain | null;
  readonly installingVersion: string | null;
  readonly autoDrainFiber: Fiber.Fiber<void, never> | null;
  readonly installWatchdogFiber: Fiber.Fiber<void, never> | null;
}

const INITIAL_INTERNAL_STATE: DrainInternalState = {
  available: null,
  drain: null,
  installingVersion: null,
  autoDrainFiber: null,
  installWatchdogFiber: null,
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

const isBlockingWorkEmpty = (snapshot: WorkSnapshot): boolean =>
  snapshot.runningTurns.length === 0 && snapshot.backgroundTasks.length === 0;

const summarizeStatus = (status: ServerUpdateStatus): ServerUpdateSummary => ({
  currentVersion: status.currentVersion,
  managed: status.managed,
  phase: status.phase,
  availableVersion: status.availableVersion,
  runningCount: status.runningTurns.length + status.backgroundTasks.length,
  waitingThreadIds:
    status.drain === null
      ? []
      : Array.from(new Set(status.drain.waiting.map((item) => item.threadId))),
});

const summariesEqual = (left: ServerUpdateSummary, right: ServerUpdateSummary): boolean =>
  left.currentVersion === right.currentVersion &&
  left.managed === right.managed &&
  left.phase === right.phase &&
  left.availableVersion === right.availableVersion &&
  left.runningCount === right.runningCount &&
  left.waitingThreadIds.length === right.waitingThreadIds.length &&
  left.waitingThreadIds.every((id, index) => id === right.waitingThreadIds[index]);

export class ServerUpdateDrain extends Context.Service<
  ServerUpdateDrain,
  {
    readonly getStatus: Effect.Effect<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly subscribeStatus: Stream.Stream<ServerUpdateStatus, ServerUpdateDrainError>;
    readonly subscribeSummary: Stream.Stream<ServerUpdateSummary, ServerUpdateDrainError>;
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
  const scope = yield* Effect.scope;

  const currentVersion = packageJson.version;
  const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
  const stateRef = yield* Ref.make<DrainInternalState>(INITIAL_INTERNAL_STATE);
  const stateLock = yield* Semaphore.make(1);
  const statusPubSub = yield* PubSub.sliding<ServerUpdateStatus>(16);
  const summaryPubSub = yield* PubSub.sliding<ServerUpdateSummary>(16);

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
        readonly hasPendingHeldEffect: number;
        readonly admittedDuringDrain: number;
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
          EXISTS (
            SELECT 1
            FROM orchestration_v2_effect_outbox AS pending_effect
            WHERE pending_effect.thread_id = run.thread_id
              AND pending_effect.status = 'pending'
              AND (
                (
                  pending_effect.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                  AND json_extract(pending_effect.payload_json, '$.runId') = run.run_id
                )
                OR pending_effect.effect_type = 'provider-runtime.continue'
              )
          ) AS hasPendingHeldEffect,
          ${UpdateDrainGate.isAdmittedChildRunRowSql(sql)} AS admittedDuringDrain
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
        WHERE ${hasPendingBackgroundTasksArraySql(sql)}
          AND thread.deleted_at IS NULL
          AND ${pendingBackgroundTaskJsonSql(sql)}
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
      // A starting run whose start effect is still pending in the outbox cannot advance during a
      // drain unless it is an admitted child of an active parent turn.
      const heldStartingDuringDrain =
        draining &&
        row.status === "starting" &&
        row.admittedDuringDrain !== 1 &&
        (row.startedAt === null || row.hasPendingHeldEffect === 1);
      const isRunning = draining
        ? row.status === "preparing" ||
          row.status === "running" ||
          (row.status === "starting" && !heldStartingDuringDrain)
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
      if (!(heldStartingDuringDrain || (row.status === "queued" && row.queueHeld !== 1))) continue;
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

    const seenFallbackTaskKeys = new Map<string, number>();
    const backgroundTasks: Array<ServerUpdateBlockerTask> = taskRows.map((row) => {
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
  ): ServerUpdateStatus => ({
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
    availableVersion:
      internal.installingVersion ??
      internal.drain?.targetVersion ??
      internal.available?.version ??
      null,
    downloadedAt: internal.available?.downloadedAt ?? null,
    waitingSince: internal.available?.waitingSince ?? null,
    runningTurns: snapshot.runningTurns,
    backgroundTasks: snapshot.backgroundTasks,
    nonBlockingWatches: snapshot.nonBlockingWatches,
    drain:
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
          },
  });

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

  const alreadyFailed = (version: string) =>
    readLauncherUpdate().pipe(
      Effect.map(
        (update) =>
          update?.targetVersion === version &&
          (update.status === "rolled-back" || update.status === "failed"),
      ),
    );

  const isLauncherUpdatePending = (version: string) =>
    readLauncherUpdate().pipe(
      Effect.map((update) => update?.targetVersion === version && update.status === "pending"),
    );

  const interruptOtherFiber = (fiber: Fiber.Fiber<void, never> | null) =>
    Effect.suspend(() =>
      fiber === null || fiber === Fiber.getCurrent()
        ? Effect.void
        : Fiber.interrupt(fiber).pipe(Effect.ignore),
    );

  const beginGateAndReadSnapshot = Effect.fn("ServerUpdateDrain.beginGateAndReadSnapshot")(
    function* (alreadyDraining: boolean, snapshotDraining = true) {
      if (!alreadyDraining) {
        yield* drainGate.beginDrain;
      }
      return yield* readWorkSnapshot(snapshotDraining).pipe(
        Effect.onError(() =>
          alreadyDraining
            ? Effect.void
            : drainGate.endDrain.pipe(Effect.andThen(outbox.notifyAvailable(["turns"], 64))),
        ),
      );
    },
  );

  const withStateLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    stateLock.withPermits(1)(Effect.uninterruptible(effect));

  const recordAvailableRelease = Effect.fn("ServerUpdateDrain.recordAvailableRelease")(function* (
    version: string,
    downloaded: boolean,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated = yield* withStateLock(
      Effect.gen(function* () {
        const latest = yield* Ref.get(stateRef);
        const sameVersion = latest.available?.version === version;
        const next: DrainInternalState = {
          ...latest,
          available: {
            version,
            downloadedAt: downloaded ? nowIso : sameVersion ? latest.available!.downloadedAt : null,
            waitingSince: sameVersion ? latest.available!.waitingSince : nowIso,
            autoDrainAnchorAt: sameVersion ? latest.available!.autoDrainAnchorAt : nowIso,
          },
        };
        yield* Ref.set(stateRef, next);
        return next;
      }),
    );
    const snapshot = yield* readWorkSnapshot(updated.drain !== null);
    yield* publishStatus(buildStatus(updated, snapshot));
  });

  const ensureStaged = Effect.fn("ServerUpdateDrain.ensureStaged")(function* (
    targetVersion: string,
  ) {
    const current = yield* Ref.get(stateRef);
    if (current.available?.version === targetVersion && current.available.downloadedAt !== null) {
      return;
    }
    yield* selfUpdate.update({ targetVersion, stageOnly: true });
    yield* recordAvailableRelease(targetVersion, true);
  });

  const abortInstall: (input: {
    readonly targetVersion: string;
    readonly reason: string;
    readonly cause?: unknown;
    readonly fromWatchdog?: boolean;
  }) => Effect.Effect<void> = Effect.fn("ServerUpdateDrain.abortInstall")(function* (input) {
    yield* Effect.logWarning(input.reason, {
      targetVersion: input.targetVersion,
      ...(input.cause === undefined ? {} : { cause: input.cause }),
    });
    const recovered = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (input.fromWatchdog && current.installingVersion === null) return null;
        yield* interruptOtherFiber(current.installWatchdogFiber);
        yield* interruptOtherFiber(current.drain?.deadlineFiber ?? null);
        const next: DrainInternalState = {
          ...current,
          drain: null,
          installingVersion: null,
          installWatchdogFiber: null,
        };
        yield* Ref.set(stateRef, next);
        yield* drainGate.endDrain;
        return next;
      }),
    );
    if (recovered === null) return;
    yield* outbox.notifyAvailable(["turns"], 64);
    const snapshot = yield* readWorkSnapshot(false).pipe(
      Effect.orElseSucceed(() => EMPTY_WORK_SNAPSHOT),
    );
    yield* publishStatus(buildStatus(recovered, snapshot));
    yield* scheduleAutoDrainTimer();
  });

  const armInstallWatchdog = Effect.fn("ServerUpdateDrain.armInstallWatchdog")(function* (
    targetVersion: string,
  ) {
    const maxDeadlineMs =
      DateTime.toEpochMillis(yield* DateTime.now) + Duration.toMillis(INSTALL_WATCHDOG_MAX_TIMEOUT);
    const fiber = yield* Effect.interruptible(
      Effect.gen(function* () {
        // Wait past online database copies while the launcher still marks this target pending.
        while (true) {
          const remainingToMaxMs = maxDeadlineMs - DateTime.toEpochMillis(yield* DateTime.now);
          if (remainingToMaxMs <= 0) break;
          yield* Effect.sleep(
            Duration.millis(
              Math.min(Duration.toMillis(INSTALL_WATCHDOG_TIMEOUT), remainingToMaxMs),
            ),
          );
          const stillInstalling = yield* Ref.get(stateRef).pipe(
            Effect.map((state) => state.installingVersion !== null),
          );
          if (!stillInstalling) return;
          if (DateTime.toEpochMillis(yield* DateTime.now) >= maxDeadlineMs) break;
          if (!(yield* isLauncherUpdatePending(targetVersion))) break;
        }
        yield* abortInstall({
          targetVersion,
          reason:
            "Server update handoff timed out waiting for process restart; reopening admission gate.",
          fromWatchdog: true,
        });
      }),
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
        if (current.installingVersion === null) {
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
    readonly drain?: ActiveDrain | null;
  }) {
    yield* interruptOtherFiber(input.current.autoDrainFiber);
    yield* interruptOtherFiber(input.current.drain?.deadlineFiber ?? null);
    const nextDrain =
      input.drain !== undefined
        ? input.drain
        : input.current.drain === null
          ? null
          : { ...input.current.drain, deadlineFiber: null };
    const next: DrainInternalState = {
      ...input.current,
      autoDrainFiber: null,
      drain: nextDrain,
      installingVersion: input.targetVersion,
    };
    yield* Ref.set(stateRef, next);
    const status = buildStatus(next, input.snapshot);
    yield* publishStatus(status);

    const installFiber = yield* Effect.interruptible(
      Effect.logInfo("Installing server update.", {
        currentVersion,
        targetVersion: input.targetVersion,
      }).pipe(Effect.andThen(selfUpdate.update({ targetVersion: input.targetVersion }))),
    ).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? armInstallWatchdog(input.targetVersion)
          : abortInstall({
              targetVersion: input.targetVersion,
              reason: input.reason,
              cause: exit.cause,
            }),
      ),
      Effect.forkIn(scope),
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
        const snapshot = yield* readWorkSnapshot(true);
        if (reason === "idle" && !isBlockingWorkEmpty(snapshot)) return null;
        return yield* startInstallLocked({
          current,
          targetVersion: current.drain.targetVersion,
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
      initialInternal.available?.version;
    if (!resolvedVersion) {
      return yield* new ServerUpdateDrainError({
        operation: "start",
        reason: "No server update is available to install.",
      });
    }
    yield* ensureStaged(resolvedVersion).pipe(
      Effect.mapError((cause) =>
        cause._tag === "ServerUpdateDrainError"
          ? cause
          : new ServerUpdateDrainError({
              operation: "start",
              reason: cause.message,
              cause,
            }),
      ),
    );

    const limitMinutes = input.limitMinutes ?? currentSettings.updateDrainLimitMinutes;
    const outcome = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (current.installingVersion !== null || current.drain !== null) {
          const snapshot = yield* readWorkSnapshot(current.drain !== null);
          return { status: buildStatus(current, snapshot), installFiber: null };
        }
        const snapshot = yield* beginGateAndReadSnapshot(false);
        if (isBlockingWorkEmpty(snapshot)) {
          return yield* startInstallLocked({
            current,
            targetVersion: resolvedVersion,
            snapshot,
            reason: "Failed to install the server update immediately on drain start.",
            drain: null,
          });
        }
        yield* interruptOtherFiber(current.autoDrainFiber);
        const now = yield* DateTime.now;
        const startedAt = DateTime.formatIso(now);
        const deadlineAt = DateTime.formatIso(DateTime.add(now, { minutes: limitMinutes }));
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
            initialTurnsByRunId: new Map(
              snapshot.runningTurns.map((turn) => [turn.runId, turn] as const),
            ),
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

    if (outcome.installFiber !== null) {
      yield* Fiber.join(outcome.installFiber).pipe(
        Effect.mapError(
          (cause) =>
            new ServerUpdateDrainError({
              operation: "start",
              reason: "Failed to install the server update.",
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
          const targetMs =
            DateTime.toEpochMillis(DateTime.makeUnsafe(current.available.autoDrainAnchorAt)) +
            currentSettings.automaticUpdateDrainAfterMinutes * 60_000;
          const targetVersion = current.available.version;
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
              yield* startDrainInternal({ targetVersion, automatic: true });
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

  const tryInstallIdle = Effect.fn("ServerUpdateDrain.tryInstallIdle")(function* (
    targetVersion: string,
  ) {
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (currentSettings === null || !currentSettings.automaticServerUpdates) return false;

    const started = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (
          current.installingVersion !== null ||
          current.drain !== null ||
          current.available?.version !== targetVersion ||
          current.available.downloadedAt === null
        ) {
          return null;
        }
        const snapshot = yield* beginGateAndReadSnapshot(false);
        if (!isBlockingWorkEmpty(snapshot)) {
          yield* drainGate.endDrain;
          yield* outbox.notifyAvailable(["turns"], 64);
          return null;
        }
        return yield* startInstallLocked({
          current,
          targetVersion,
          snapshot,
          reason: "Automatic idle server update install failed.",
          drain: null,
        });
      }),
    );
    if (started === null) return false;
    return yield* Fiber.join(started.installFiber).pipe(
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );
  });

  const stageAndMaybeInstall = Effect.fn("ServerUpdateDrain.stageAndMaybeInstall")(function* (
    targetVersion: string,
  ) {
    yield* ensureStaged(targetVersion);
    if (!(yield* tryInstallIdle(targetVersion))) {
      yield* scheduleAutoDrainTimer();
    }
  });

  const handleWorkChange = Effect.fn("ServerUpdateDrain.handleWorkChange")(function* () {
    const action = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (
          current.installingVersion !== null ||
          (current.available === null && current.drain === null)
        ) {
          return null;
        }
        const snapshot = yield* readWorkSnapshot(current.drain !== null);
        if (current.drain !== null) {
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
          const next =
            newlyFinished.length === 0
              ? current
              : {
                  ...current,
                  drain: {
                    ...current.drain,
                    finished: [...current.drain.finished, ...newlyFinished],
                  },
                };
          if (next !== current) {
            yield* Ref.set(stateRef, next);
          }
          yield* publishStatus(buildStatus(next, snapshot));
          return isBlockingWorkEmpty(snapshot) ? ({ kind: "finish-drain" } as const) : null;
        }

        yield* publishStatus(buildStatus(current, snapshot));
        if (
          current.available !== null &&
          current.available.downloadedAt !== null &&
          isBlockingWorkEmpty(snapshot)
        ) {
          return { kind: "try-idle-install", targetVersion: current.available.version } as const;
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
          const snapshot = yield* readWorkSnapshot(current.drain !== null);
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
          const deadlineAt = DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(current.drain.startedAt), {
              minutes: nextSettings.updateDrainLimitMinutes,
            }),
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
    const targetVersion = yield* resolveNewestVersion(cliReleaseChannelOf(currentVersion)).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    if (compareExactServiceVersions(targetVersion, currentVersion) <= 0) return;
    if (yield* alreadyFailed(targetVersion)) return;

    const current = yield* Ref.get(stateRef);
    if (current.installingVersion !== null) return;
    const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (currentSettings === null || !currentSettings.automaticServerUpdates) {
      // With automatic updates off, only record the available version; manual drain or install stages on demand.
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
            events
              .streamApplicationEvents({ afterSequence })
              .pipe(
                Stream.filter((stored) => "event" in stored && WORK_EVENTS.has(stored.event.type)),
              ),
          ),
        ),
      ).pipe(
        Stream.filterEffect(() =>
          Ref.get(stateRef).pipe(
            Effect.map(
              (state) =>
                state.installingVersion === null &&
                (state.available !== null || state.drain !== null),
            ),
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
    const snapshot = yield* readWorkSnapshot(internal.drain !== null);
    return buildStatus(internal, snapshot);
  });

  const readSummary = Effect.fn("ServerUpdateDrain.readSummary")(function* () {
    const internal = yield* Ref.get(stateRef);
    if (
      !launcher.managed ||
      (internal.available === null &&
        internal.drain === null &&
        internal.installingVersion === null)
    ) {
      return summarizeStatus(buildStatus(internal, EMPTY_WORK_SNAPSHOT));
    }
    const snapshot = yield* readWorkSnapshot(internal.drain !== null);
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
    return yield* cancelDrainInternal(false);
  });

  const installNow: ServerUpdateDrain["Service"]["installNow"] = Effect.fn(
    "ServerUpdateDrain.installNow",
  )(function* (input) {
    const started = yield* withStateLock(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        const targetVersion =
          input?.targetVersion?.trim() ||
          current.drain?.targetVersion ||
          current.available?.version;
        if (!targetVersion) {
          return yield* new ServerUpdateDrainError({
            operation: "install",
            reason: "No server update version is available to install.",
          });
        }
        if (current.installingVersion !== null) {
          return yield* new ServerUpdateDrainError({
            operation: "install",
            reason: "A server update is already installing.",
          });
        }
        const wasDraining = current.drain !== null;
        // Close admission before preflight so no new turn slips in while validating the staged runtime.
        const snapshot = yield* beginGateAndReadSnapshot(wasDraining, wasDraining);
        return yield* startInstallLocked({
          current,
          targetVersion,
          snapshot,
          reason: "Manual server update install failed.",
        });
      }),
    );
    return yield* Fiber.join(started.installFiber);
  });

  return ServerUpdateDrain.of({
    getStatus: getStatus(),
    subscribeStatus,
    subscribeSummary,
    startDrain,
    cancelDrain: cancelDrain(),
    installNow,
  });
});

export const layer = Layer.effect(ServerUpdateDrain, make);

export const layerTest = (
  overrides: Partial<ServerUpdateDrain["Service"]> = {},
): Layer.Layer<ServerUpdateDrain> => {
  const idleStatus: ServerUpdateStatus = {
    currentVersion: packageJson.version,
    managed: false,
    phase: "idle",
    availableVersion: null,
    downloadedAt: null,
    waitingSince: null,
    runningTurns: [],
    backgroundTasks: [],
    nonBlockingWatches: [],
    drain: null,
  };
  return Layer.succeed(
    ServerUpdateDrain,
    ServerUpdateDrain.of({
      getStatus: Effect.succeed(idleStatus),
      subscribeStatus: Stream.succeed(idleStatus),
      subscribeSummary: Stream.succeed(summarizeStatus(idleStatus)),
      startDrain: Effect.fn("ServerUpdateDrain.startDrain")(() =>
        Effect.fail(
          new ServerUpdateDrainError({
            operation: "start",
            reason: "No server update is available to install.",
          }),
        ),
      ),
      cancelDrain: Effect.succeed(idleStatus),
      installNow: Effect.fn("ServerUpdateDrain.installNow")(() =>
        Effect.fail(
          new ServerUpdateDrainError({
            operation: "install",
            reason: "No server update version is available to install.",
          }),
        ),
      ),
      ...overrides,
    }),
  );
};
