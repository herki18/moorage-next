import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ServerSelfUpdateError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as UpdateDrainGate from "../orchestration-v2/UpdateDrainGate.ts";
import * as UpdateDrainHeldStore from "../orchestration-v2/UpdateDrainHeldStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as ServerUpdateDrain from "./ServerUpdateDrain.ts";

interface HarnessOptions {
  readonly settings?: Parameters<typeof Settings.layerTest>[0];
  readonly managed?: boolean;
  readonly failInstall?: boolean;
}

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const stagedQueue = yield* Queue.unbounded<string>();
    const fullUpdateCalls = yield* Queue.unbounded<string>();
    const failInstallRef = yield* Ref.make(options.failInstall ?? false);

    const layerSelfUpdate = Layer.succeed(
      ServerSelfUpdate.ServerSelfUpdate,
      ServerSelfUpdate.ServerSelfUpdate.of({
        update: Effect.fn(function* (input) {
          if (input.stageOnly) {
            yield* Queue.offer(stagedQueue, input.targetVersion);
            return { targetVersion: input.targetVersion, method: "boot-service" as const };
          }
          if (yield* Ref.get(failInstallRef)) {
            return yield* new ServerSelfUpdateError({ reason: "Preflight failed" });
          }
          yield* Queue.offer(fullUpdateCalls, input.targetVersion);
          return { targetVersion: input.targetVersion, method: "boot-service" as const };
        }),
        commitDesktopUpdate: () => Effect.never,
      }),
    );
    const managed = options.managed ?? true;
    const layerLauncher = Layer.succeed(
      ServiceLauncherClient.ServiceLauncherClient,
      ServiceLauncherClient.ServiceLauncherClient.of({
        managed,
        protocol: managed ? 4 : undefined,
        requestUpdate: () => Effect.never,
        prepareTrial: () => Effect.undefined,
      }),
    );
    const layerReleases = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json([{ tag_name: "v999.0.0", draft: false, assets: [] }]),
          ),
        ),
      ),
    );
    const baseLayer = Layer.mergeAll(
      SqlitePersistence.layerMemory,
      Settings.layerTest(options.settings),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-update-drain-" }),
      UpdateDrainGate.layer,
      UpdateDrainHeldStore.layerMemory(),
    ).pipe(Layer.provideMerge(NodeServices.layer));

    const infraLayer = Layer.mergeAll(OrchestrationEventStore.layer, EffectOutbox.layer).pipe(
      Layer.provideMerge(baseLayer),
    );

    const fullLayer = ServerUpdateDrain.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(infraLayer, layerSelfUpdate, layerLauncher, layerReleases)),
    );

    return {
      layer: fullLayer,
      stagedQueue,
      fullUpdateCalls,
      failInstallRef,
    };
  });

const seedProjectAndThread = Effect.fn(function* (input: {
  readonly projectId: string;
  readonly projectTitle: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly threadPayload?: Record<string, unknown>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT OR IGNORE INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES
      (${input.projectId}, ${input.projectTitle}, '/tmp/project', '[]', ${now}, ${now})
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, payload_json)
    VALUES
      (${input.threadId}, ${input.projectId}, ${input.threadTitle}, 'codex', 'full-access', 'default',
       ${now}, ${now}, ${JSON.stringify(input.threadPayload ?? {})})
  `;
});

const insertMessage = Effect.fn(function* (input: {
  readonly messageId: string;
  readonly threadId: string;
  readonly runId?: string | null;
  readonly createdBy?: "user" | "agent";
  readonly scheduledTaskId?: string;
  readonly senderThreadId?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const payload = {
    id: input.messageId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    role: "user",
    createdBy: input.createdBy ?? "user",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
    text: "prompt",
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
    VALUES
      (${input.messageId}, ${input.threadId}, ${input.runId ?? null}, 'user', 0, ${now}, ${now}, ${JSON.stringify(payload)})
  `;
});

const insertRun = Effect.fn(function* (input: {
  readonly runId: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: string;
  readonly startedAt?: string | null;
  readonly model?: string;
  readonly userMessageId?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const payload = {
    startedAt: input.startedAt === undefined ? now : input.startedAt,
    modelSelection: { instanceId: "codex", model: input.model ?? "gpt-5.4" },
    ...(input.userMessageId === undefined ? {} : { userMessageId: input.userMessageId }),
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
    VALUES
      (${input.runId}, ${input.threadId}, ${input.ordinal}, 'codex', 'codex', ${input.status}, ${now}, ${JSON.stringify(payload)})
  `;
});

let nextWorkEventSeq = 1;

const emitWorkEvent = Effect.fn(function* (threadId: string, runId: string) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const now = yield* DateTime.now;
  const eventSeq = nextWorkEventSeq++;
  const stored = yield* events.appendAgentEvents({
    events: [
      {
        id: EventId.make(`event:work:${runId}:${eventSeq}`),
        type: "run.updated",
        threadId: ThreadId.make(threadId),
        runId: RunId.make(runId),
        occurredAt: now,
        payload: {
          id: RunId.make(runId),
          threadId: ThreadId.make(threadId),
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:${runId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
  yield* events.publishCommitted(stored);
});

it.effect(
  "PR watches do not block updates and reactive idle installs through update() with fresh preflight",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-pr",
          threadTitle: "PR Watch Thread",
          threadPayload: {
            pullRequests: [
              {
                number: 42,
                title: "Fix update drain",
                repository: "herki18/moorage-next",
                watch: { checksPending: true, startedAt: "2026-12-17T00:00:00.000Z" },
              },
            ],
          },
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-run",
          threadTitle: "Active Agent Thread",
        });
        yield* insertRun({
          runId: "run-1",
          threadId: "thread-run",
          ordinal: 1,
          status: "running",
        });

        // Trigger initial release check (stages 999.0.0; blocked by run-1, not by PR watch).
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
        expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);

        const waitingStatus = yield* drain.getStatus;
        expect(waitingStatus.phase).toBe("waiting");
        expect(waitingStatus.availableVersion).toBe("999.0.0");
        expect(waitingStatus.runningTurns.map((t) => t.threadTitle)).toEqual([
          "Active Agent Thread",
        ]);
        expect(waitingStatus.nonBlockingWatches).toHaveLength(1);
        expect(waitingStatus.nonBlockingWatches[0]?.prNumber).toBe(42);

        // Complete the running turn while the PR watch is still pending: installs reactively through update().
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-1'`;
        yield* emitWorkEvent("thread-run", "run-1");
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "startDrain holds new turns atomically, lets running work finish, persists held runs, and cancel resumes them",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
        const heldStore = yield* UpdateDrainHeldStore.UpdateDrainHeldStore;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-a",
          threadTitle: "Running Thread",
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-b",
          threadTitle: "Waiting Thread",
        });
        yield* insertRun({
          runId: "run-running",
          threadId: "thread-a",
          ordinal: 1,
          status: "running",
        });

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        // Verify atomic admission gate: an in-flight admission finishes before beginDrain returns.
        const admissionStarted = yield* Deferred.make<void>();
        const releaseAdmission = yield* Deferred.make<void>();
        const admissionFiber = yield* drainGate
          .withTurnAdmission(
            Deferred.succeed(admissionStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAdmission)),
              Effect.as("admitted"),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(admissionStarted);

        const startDrainFiber = yield* drain.startDrain().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseAdmission, undefined);
        expect(Option.getOrUndefined(yield* Fiber.join(admissionFiber))).toBe("admitted");
        const drainingStatus = yield* Fiber.join(startDrainFiber);
        expect(drainingStatus.phase).toBe("draining");

        // Enqueue a new user turn on thread-b while draining: outbox must hold it, control keeps running.
        yield* insertMessage({
          messageId: "msg-waiting",
          threadId: "thread-b",
          runId: "run-waiting",
          createdBy: "user",
        });
        yield* insertRun({
          runId: "run-waiting",
          threadId: "thread-b",
          ordinal: 1,
          status: "starting",
          startedAt: null,
          userMessageId: "msg-waiting",
        });
        yield* outbox.enqueue([
          {
            id: "effect:start-waiting",
            commandId: CommandId.make("cmd:start-waiting"),
            threadId: ThreadId.make("thread-b"),
            request: { type: "provider-turn.start", runId: RunId.make("run-waiting") },
          },
          {
            id: "effect:control-title",
            commandId: CommandId.make("cmd:control-title"),
            threadId: ThreadId.make("thread-b"),
            request: { type: "provider-session.apply-thread-title", title: "Renamed" },
          },
        ]);

        // Turns lane refuses to claim the held start; control lane still claims.
        expect(Option.isNone(yield* outbox.claimNext({ workerId: "w1", lane: "turns" }))).toBe(
          true,
        );
        const controlClaim = yield* outbox.claimNext({ workerId: "w1", lane: "control" });
        expect(Option.isSome(controlClaim)).toBe(true);
        yield* outbox.succeed({ effectId: "effect:control-title", workerId: "w1" });

        // Status lists run-running as running and run-waiting as waiting.
        const midStatus = yield* drain.getStatus;
        expect(midStatus.runningTurns.map((t) => t.runId)).toEqual([RunId.make("run-running")]);
        expect(midStatus.drain?.waiting.map((w) => w.runId)).toEqual([RunId.make("run-waiting")]);

        // Lightweight summary stream emits phase, runningCount, and waitingThreadIds without full lists.
        const summaryOpt = yield* drain.subscribeSummary.pipe(Stream.runHead);
        expect(Option.getOrThrow(summaryOpt)).toEqual({
          currentVersion: midStatus.currentVersion,
          managed: true,
          phase: "draining",
          availableVersion: "999.0.0",
          runningCount: 1,
          waitingThreadIds: [ThreadId.make("thread-b")],
        });

        // Cancelling the drain makes the held turn immediately claimable.
        const cancelledStatus = yield* drain.cancelDrain;
        expect(cancelledStatus.phase).toBe("waiting");
        const claimedAfterCancel = yield* outbox.claimNext({ workerId: "w1", lane: "turns" });
        expect(Option.isSome(claimedAfterCancel)).toBe(true);
        yield* outbox.deferForDrain({ effectId: "effect:start-waiting", workerId: "w1" });

        // Drain again and finish the running turn: installs and persists run-waiting in UpdateDrainHeldStore.
        yield* drain.startDrain();
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-running'`;
        yield* emitWorkEvent("thread-a", "run-running");
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
        const persistedHeld = yield* heldStore.read;
        expect(persistedHeld.has(RunId.make("run-waiting"))).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "draining admits delegated child turns of an active parent while holding user, scheduled, and top-level turns",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const outbox = yield* EffectOutbox.EffectOutboxV2;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-parent",
          threadTitle: "Parent Thread",
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-child",
          threadTitle: "Delegated Child",
          threadPayload: {
            lineage: {
              parentThreadId: "thread-parent",
              relationshipToParent: "subagent",
              rootThreadId: "thread-parent",
            },
          },
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-top-agent",
          threadTitle: "New Top-Level Agent Thread",
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-sched",
          threadTitle: "Scheduled Task Thread",
        });

        yield* insertRun({
          runId: "run-parent",
          threadId: "thread-parent",
          ordinal: 1,
          status: "running",
        });

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
        yield* drain.startDrain();

        // 1) Delegated child of the active parent -> ADMITTED.
        yield* insertMessage({
          messageId: "msg-child",
          threadId: "thread-child",
          runId: "run-child",
          createdBy: "agent",
          senderThreadId: "thread-parent",
        });
        yield* insertRun({
          runId: "run-child",
          threadId: "thread-child",
          ordinal: 1,
          status: "starting",
          startedAt: null,
          userMessageId: "msg-child",
        });
        // 2) New top-level thread created by agent -> HELD.
        yield* insertMessage({
          messageId: "msg-top-agent",
          threadId: "thread-top-agent",
          runId: "run-top-agent",
          createdBy: "agent",
        });
        yield* insertRun({
          runId: "run-top-agent",
          threadId: "thread-top-agent",
          ordinal: 1,
          status: "starting",
          startedAt: null,
          userMessageId: "msg-top-agent",
        });
        // 3) Scheduled task -> HELD.
        yield* insertMessage({
          messageId: "msg-sched",
          threadId: "thread-sched",
          runId: "run-sched",
          createdBy: "agent",
          scheduledTaskId: "sched-1",
        });
        yield* insertRun({
          runId: "run-sched",
          threadId: "thread-sched",
          ordinal: 1,
          status: "starting",
          startedAt: null,
          userMessageId: "msg-sched",
        });

        yield* outbox.enqueue([
          {
            id: "effect:start-top-agent",
            commandId: CommandId.make("cmd:top-agent"),
            threadId: ThreadId.make("thread-top-agent"),
            request: { type: "provider-turn.start", runId: RunId.make("run-top-agent") },
          },
          {
            id: "effect:start-sched",
            commandId: CommandId.make("cmd:sched"),
            threadId: ThreadId.make("thread-sched"),
            request: { type: "provider-turn.start", runId: RunId.make("run-sched") },
          },
          {
            id: "effect:start-child",
            commandId: CommandId.make("cmd:child"),
            threadId: ThreadId.make("thread-child"),
            request: { type: "provider-turn.start", runId: RunId.make("run-child") },
          },
        ]);

        // Only the delegated child turn is claimable during drain!
        const claimed = yield* outbox.claimNext({ workerId: "w1", lane: "turns" });
        expect(Option.isSome(claimed)).toBe(true);
        expect(Option.getOrThrow(claimed).id).toBe("effect:start-child");
        // No other turns are claimable.
        expect(Option.isNone(yield* outbox.claimNext({ workerId: "w2", lane: "turns" }))).toBe(
          true,
        );

        // Status counts the admitted child as running (not waiting), and the other two as waiting.
        const status = yield* drain.getStatus;
        expect(status.runningTurns.map((t) => t.runId)).toEqual([
          RunId.make("run-parent"),
          RunId.make("run-child"),
        ]);
        expect(status.drain?.waiting.map((w) => w.runId).toSorted()).toEqual([
          RunId.make("run-sched"),
          RunId.make("run-top-agent"),
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "prepared restart continuation with non-null startedAt and held effect counts as waiting and does not stall drain",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const outbox = yield* EffectOutbox.EffectOutboxV2;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-running",
          threadTitle: "Active Turn",
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-cont",
          threadTitle: "Prepared Continuation",
        });
        yield* insertRun({
          runId: "run-active",
          threadId: "thread-running",
          ordinal: 1,
          status: "running",
        });
        // A prepared continuation run can have status='starting' with non-null startedAt while its
        // outbox effect is still pending and held by the drain gate.
        yield* insertRun({
          runId: "run-cont",
          threadId: "thread-cont",
          ordinal: 1,
          status: "starting",
        });
        yield* outbox.enqueue([
          {
            id: "effect:cont-start",
            commandId: CommandId.make("cmd:cont-start"),
            threadId: ThreadId.make("thread-cont"),
            request: { type: "provider-turn.start", runId: RunId.make("run-cont") },
          },
        ]);

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        const status = yield* drain.startDrain();
        expect(status.runningTurns.map((t) => t.runId)).toEqual([RunId.make("run-active")]);
        expect(status.drain?.waiting.map((w) => w.runId)).toEqual([RunId.make("run-cont")]);

        // When run-active finishes, the drain completes immediately without stalling on run-cont!
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-active'`;
        yield* emitWorkEvent("thread-running", "run-active");
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "stages updates when automaticServerUpdates is off, allows manual drain, and cancels only automatic drains when disabled",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        settings: {
          automaticServerUpdates: false,
          automaticUpdateDrainAfterMinutes: 5,
          updateDrainLimitMinutes: 10,
        },
      });
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const settings = yield* Settings.ServerSettingsService;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-busy",
          threadTitle: "Busy Turn",
        });
        yield* insertRun({
          runId: "run-busy",
          threadId: "thread-busy",
          ordinal: 1,
          status: "running",
        });

        // With automatic updates off, the update is still learned and staged so Settings shows it.
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
        const waiting = yield* drain.getStatus;
        expect(waiting.phase).toBe("waiting");
        expect(waiting.availableVersion).toBe("999.0.0");

        // No automatic drain triggers after 6m.
        yield* TestClock.adjust("6 minutes");
        expect((yield* drain.getStatus).phase).toBe("waiting");
        expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);

        // Manual drain works even with automaticServerUpdates off.
        const manualDraining = yield* drain.startDrain();
        expect(manualDraining.phase).toBe("draining");
        expect(manualDraining.drain?.automatic).toBe(false);
        yield* drain.cancelDrain;

        // Re-enable automatic updates -> automatic drain triggers after wait delay.
        const autoDrainStarted = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.phase === "draining" && next.drain?.automatic === true),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* settings.updateSettings({ automaticServerUpdates: true });
        yield* TestClock.adjust("5 minutes");
        expect(Option.isSome(yield* Fiber.join(autoDrainStarted))).toBe(true);

        // Turning automatic updates off during an automatic drain cancels it.
        const cancelledByToggle = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.phase === "waiting" && next.drain === null),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* settings.updateSettings({ automaticServerUpdates: false });
        expect(Option.isSome(yield* Fiber.join(cancelledByToggle))).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "install watchdog reopens the gate and clears installing if launcher never stops the server",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
        const heldStore = yield* UpdateDrainHeldStore.UpdateDrainHeldStore;

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        // Idle server: startDrain installs immediately and arms the watchdog.
        const status = yield* drain.startDrain();
        expect(status.phase).toBe("installing");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
        expect(yield* drainGate.isDraining).toBe(true);

        // Launcher accepted the install but process never exited: after 3 minutes watchdog recovers.
        yield* TestClock.adjust("3 minutes");
        expect(yield* drainGate.isDraining).toBe(false);
        expect((yield* drain.getStatus).phase).toBe("waiting");
        expect((yield* heldStore.read).size).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "background task fallback ids stay stable when earlier tasks finish, and unmanaged servers skip watchers",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ managed: false });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const now = DateTime.formatIso(yield* DateTime.now);

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-tasks",
          threadTitle: "Tasks Thread",
        });
        const initialTasks = [
          { kind: "background_task", label: "Task A", startedAt: "2026-12-17T00:00:00.000Z" },
          { kind: "background_task", label: "Task B", startedAt: "2026-12-17T00:01:00.000Z" },
        ];
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, provider_instance_id, status, updated_at, payload_json)
          VALUES
            ('pt-1', 'thread-tasks', 'codex', 'codex', 'active', ${now}, ${JSON.stringify({ pendingBackgroundTasks: initialTasks })})
        `;

        // Unmanaged server never stages or watches.
        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.size(harness.stagedQueue)).toBe(0);

        const first = yield* drain.getStatus;
        expect(first.managed).toBe(false);
        expect(first.backgroundTasks).toHaveLength(2);
        const taskBIdBefore = first.backgroundTasks[1]!.taskId;

        // Remove Task A: Task B's fallback taskId must not shift!
        yield* sql`
          UPDATE orchestration_v2_projection_provider_threads
          SET payload_json = ${JSON.stringify({ pendingBackgroundTasks: [initialTasks[1]] })}
          WHERE provider_thread_id = 'pt-1'
        `;
        const second = yield* drain.getStatus;
        expect(second.backgroundTasks).toHaveLength(1);
        expect(second.backgroundTasks[0]!.taskId).toBe(taskBIdBefore);
      }).pipe(Effect.provide(harness.layer));
    }),
);
