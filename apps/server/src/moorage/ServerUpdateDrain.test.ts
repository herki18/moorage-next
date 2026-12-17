import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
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
}

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const stagedQueue = yield* Queue.unbounded<string>();
    const installedQueue = yield* Queue.unbounded<string>();
    const fullUpdateCalls = yield* Queue.unbounded<string>();

    const layerSelfUpdate = Layer.succeed(
      ServerSelfUpdate.ServerSelfUpdate,
      ServerSelfUpdate.ServerSelfUpdate.of({
        update: Effect.fn(function* (input) {
          if (input.stageOnly) {
            yield* Queue.offer(stagedQueue, input.targetVersion);
            return { targetVersion: input.targetVersion, method: "boot-service" as const };
          }
          yield* Queue.offer(fullUpdateCalls, input.targetVersion);
          return { targetVersion: input.targetVersion, method: "boot-service" as const };
        }),
        installStaged: Effect.fn(function* (targetVersion) {
          yield* Queue.offer(installedQueue, targetVersion);
          return { targetVersion, method: "boot-service" as const };
        }),
        commitDesktopUpdate: () => Effect.never,
      }),
    );
    const layerLauncher = Layer.succeed(
      ServiceLauncherClient.ServiceLauncherClient,
      ServiceLauncherClient.ServiceLauncherClient.of({
        managed: true,
        protocol: 4,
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
      installedQueue,
      fullUpdateCalls,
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
  "PR watches do not block updates and reactive idle installs staged runtime without preflight",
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
        expect(yield* Queue.size(harness.installedQueue)).toBe(0);

        const waitingStatus = yield* drain.getStatus;
        expect(waitingStatus.phase).toBe("waiting");
        expect(waitingStatus.availableVersion).toBe("999.0.0");
        expect(waitingStatus.runningTurns.map((t) => t.threadTitle)).toEqual([
          "Active Agent Thread",
        ]);
        expect(waitingStatus.nonBlockingWatches).toHaveLength(1);
        expect(waitingStatus.nonBlockingWatches[0]?.prNumber).toBe(42);

        // Complete the running turn while the PR watch is still pending: update installs reactively via installStaged.
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-1'`;
        yield* emitWorkEvent("thread-run", "run-1");
        expect(yield* Queue.take(harness.installedQueue)).toBe("999.0.0");
        expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);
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

        // Enqueue a new turn on thread-b while draining: outbox must hold it, control keeps running.
        yield* insertRun({
          runId: "run-waiting",
          threadId: "thread-b",
          ordinal: 1,
          status: "starting",
          startedAt: null,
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

        // Turns lane refuses to claim the held start; control lane still claims!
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
        expect(yield* Queue.take(harness.installedQueue)).toBe("999.0.0");
        const persistedHeld = yield* heldStore.read;
        expect(persistedHeld.has(RunId.make("run-waiting"))).toBe(true);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "automatic drain triggers after wait delay, respects drain limit, and stays off when automatic updates are disabled",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        settings: {
          automaticServerUpdates: true,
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
          threadTitle: "Endless Turn",
        });
        yield* insertRun({
          runId: "run-endless",
          threadId: "thread-busy",
          ordinal: 1,
          status: "running",
        });

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        // Disable automatic updates before the 5m wait expires: no automatic drain starts.
        yield* settings.updateSettings({ automaticServerUpdates: false });
        yield* TestClock.adjust("6 minutes");
        expect((yield* drain.getStatus).phase).toBe("waiting");
        expect(yield* Queue.size(harness.installedQueue)).toBe(0);

        // Re-enable automatic updates: elapsed wait is already > 5m, so automatic drain starts now.
        const drainStarted = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.phase === "draining"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* settings.updateSettings({ automaticServerUpdates: true });
        const drainingOption = yield* Fiber.join(drainStarted);
        expect(Option.isSome(drainingOption)).toBe(true);
        const status = Option.getOrThrow(drainingOption);
        expect(status.phase).toBe("draining");
        expect(status.drain?.automatic).toBe(true);

        // Shorten the drain limit to 2m: the active drain installs at the new 2m deadline.
        const limitUpdated = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.drain?.limitMinutes === 2),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* settings.updateSettings({ updateDrainLimitMinutes: 2 });
        expect(Option.isSome(yield* Fiber.join(limitUpdated))).toBe(true);
        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.take(harness.installedQueue)).toBe("999.0.0");
      }).pipe(Effect.provide(harness.layer));
    }),
);
