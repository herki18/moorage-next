import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSelfUpdateError, type ServerSelfUpdateInput } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { PinnedRuntimePreflightBlockedError } from "../cloud/pinnedRuntime.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import { SERVICE_STATE_FILE } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as UpdateDrainGate from "../orchestration-v2/UpdateDrainGate.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Settings from "../serverSettings.ts";
import * as ServerUpdateDrain from "./ServerUpdateDrain.ts";
import * as UpdateDrainHold from "./UpdateDrainHold.ts";

interface HarnessOptions {
  readonly settings?: Parameters<typeof Settings.layerTest>[0];
  readonly managed?: boolean;
  readonly failInstall?: boolean;
  readonly onInstallStart?: () => Effect.Effect<void>;
  readonly onStage?: (version: string) => Effect.Effect<void>;
}

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const stagedQueue = yield* Queue.unbounded<string>();
    const fullUpdateCalls = yield* Queue.unbounded<string>();
    const stateFileReads = yield* Queue.unbounded<string>();
    const failInstallRef = yield* Ref.make(options.failInstall ?? false);
    const releaseVersionRef = yield* Ref.make("999.0.0");
    const failStagingRef = yield* Ref.make<ServerSelfUpdateError | null>(null);
    const updateRequests = yield* Ref.make<ReadonlyArray<ServerSelfUpdateInput>>([]);

    const layerSelfUpdate = Layer.succeed(
      ServerSelfUpdate.ServerSelfUpdate,
      ServerSelfUpdate.ServerSelfUpdate.of({
        update: Effect.fn(function* (input) {
          if (input.stageOnly) {
            yield* Queue.offer(stagedQueue, input.targetVersion);
            if (options.onStage) yield* options.onStage(input.targetVersion);
            const failure = yield* Ref.get(failStagingRef);
            if (failure !== null) return yield* failure;
            return { targetVersion: input.targetVersion, method: "boot-service" as const };
          }
          if (options.onInstallStart) {
            yield* options.onInstallStart();
          }
          if (yield* Ref.get(failInstallRef)) {
            return yield* new ServerSelfUpdateError({ reason: "Preflight failed" });
          }
          yield* Ref.update(updateRequests, (requests) => [...requests, input]);
          yield* Queue.offer(fullUpdateCalls, input.targetVersion);
          return { targetVersion: input.targetVersion, method: "boot-service" as const };
        }),
        releaseHandoff: Effect.void,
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
        Ref.get(releaseVersionRef).pipe(
          Effect.map((version) =>
            HttpClientResponse.fromWeb(
              request,
              Response.json([{ tag_name: `v${version}`, draft: false, assets: [] }]),
            ),
          ),
        ),
      ),
    );
    const observedFsLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return {
          ...fs,
          readFileString: (filePath: string, encoding?: string) =>
            fs
              .readFileString(filePath, encoding)
              .pipe(
                Effect.ensuring(
                  filePath.endsWith(SERVICE_STATE_FILE)
                    ? Queue.offer(stateFileReads, filePath).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        };
      }),
    ).pipe(Layer.provide(NodeServices.layer));

    const baseLayer = Layer.mergeAll(
      SqlitePersistence.layerMemory,
      Settings.layerTest(options.settings),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-update-drain-" }),
      UpdateDrainHold.layerMemory,
      ServerSelfUpdate.layerRefusedUpdates,
      ManagedPolicy.layerTest(),
    ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, observedFsLayer)));

    const infraLayer = Layer.mergeAll(
      OrchestrationEventStore.layer,
      EffectOutbox.layer,
      UpdateDrainGate.layer,
    ).pipe(Layer.provideMerge(baseLayer));

    const depsLayer = Layer.mergeAll(infraLayer, layerSelfUpdate, layerLauncher, layerReleases);
    const fullLayer = ServerUpdateDrain.layer.pipe(Layer.provideMerge(depsLayer));

    return {
      layer: fullLayer,
      depsLayer,
      stagedQueue,
      fullUpdateCalls,
      stateFileReads,
      failInstallRef,
      releaseVersionRef,
      failStagingRef,
      updateRequests,
    };
  });

/** The first of two checks for a new release has ended once the second one reads the state file. */
const twoMoreChecks = Effect.fn(function* (stateFileReads: Queue.Queue<string>) {
  yield* Queue.clear(stateFileReads);
  for (const _check of [1, 2]) {
    yield* TestClock.adjust("10 minutes");
    yield* Queue.take(stateFileReads);
  }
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

/** An agent Claude runs itself: work of its own, on the thread of the agent or turn that started it. */
const insertClaudeAgent = Effect.fn(function* (input: {
  readonly agentId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly childThreadId: string;
  readonly title: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status,
       started_at, updated_at, payload_json)
    VALUES
      (${input.agentId}, ${input.threadId}, ${input.runId}, 'node-1', 'claudeAgent',
       ${input.childThreadId}, 'provider_native', 'running', ${now}, ${now},
       ${JSON.stringify({ title: input.title })})
  `;
});

let nextWorkEventSeq = 1;

const finishClaudeAgent = Effect.fn(function* (agentId: string, threadId: string) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const now = yield* DateTime.now;
  yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = ${agentId}`;
  const stored = yield* events.appendAgentEvents({
    events: [
      {
        id: EventId.make(`event:agent:${agentId}:${nextWorkEventSeq++}`),
        type: "subagent.updated",
        threadId: ThreadId.make(threadId),
        occurredAt: now,
        payload: {
          id: NodeId.make(agentId),
          threadId: ThreadId.make(threadId),
          runId: null,
          parentNodeId: NodeId.make("node-1"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "",
          title: null,
          model: null,
          status: "completed",
          result: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  yield* events.publishCommitted(stored);
});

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
            RunId.make("run-admitted"),
            Deferred.succeed(admissionStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAdmission)),
              Effect.as("admitted"),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(admissionStarted);

        const startDrainFiber = yield* drain.startDrain.pipe(Effect.forkChild);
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
        expect(midStatus.waiting.map((w) => w.runId)).toEqual([RunId.make("run-waiting")]);

        // Lightweight summary stream emits phase, runningCount, and waitingThreadIds without full lists.
        const summaryOpt = yield* drain.subscribeSummary.pipe(Stream.runHead);
        expect(Option.getOrThrow(summaryOpt)).toEqual({
          currentVersion: midStatus.currentVersion,
          managed: true,
          phase: "draining",
          availableVersion: "999.0.0",
          runningCount: 1,
          deadlineAt: midStatus.drain?.deadlineAt,
          waitingThreadIds: [ThreadId.make("thread-b")],
          sendNowThreadIds: [ThreadId.make("thread-b")],
        });

        // Cancelling the drain makes the held turn immediately claimable.
        const cancelledStatus = yield* drain.cancelDrain;
        expect(cancelledStatus.phase).toBe("waiting");
        const claimedAfterCancel = yield* outbox.claimNext({ workerId: "w1", lane: "turns" });
        expect(Option.isSome(claimedAfterCancel)).toBe(true);
        yield* outbox.deferForDrain({ effectId: "effect:start-waiting", workerId: "w1" });

        // Drain again and finish the running turn: installs while keeping the gate closed for shutdown recovery.
        yield* drain.startDrain;
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-running'`;
        yield* emitWorkEvent("thread-a", "run-running");
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
        expect(yield* drainGate.isDraining).toBe(true);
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
        yield* drain.startDrain;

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
        expect(status.waiting.map((w) => w.runId).toSorted()).toEqual([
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

        // The worker took it just before the drain; the gate will send it back.
        yield* outbox.claimNext({ workerId: "w1", lane: "turns" });

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        const status = yield* drain.startDrain;
        expect(status.runningTurns.map((t) => t.runId)).toEqual([RunId.make("run-active")]);
        expect(status.waiting.map((w) => w.runId)).toEqual([RunId.make("run-cont")]);

        // When run-active finishes, the drain completes immediately without stalling on run-cont!
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-active'`;
        yield* emitWorkEvent("thread-running", "run-active");
        yield* TestClock.adjust("200 millis");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "checks without staging when automaticServerUpdates is off, stages on demand, and cancels only automatic drains when disabled",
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

        // With automatic updates off, the update is learned without downloading/staging.
        const learned = yield* drain.subscribeStatus.pipe(
          Stream.filter(
            (status) => status.phase === "waiting" && status.availableVersion === "999.0.0",
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 minute");
        const waiting = Option.getOrThrow(yield* Fiber.join(learned));
        expect(yield* Queue.size(harness.stagedQueue)).toBe(0);
        expect(waiting.phase).toBe("waiting");
        expect(waiting.availableVersion).toBe("999.0.0");
        expect(waiting.downloadedAt).toBeNull();
        expect(waiting.runningTurns).toHaveLength(1);

        // No automatic drain triggers after 6m.
        yield* TestClock.adjust("6 minutes");
        expect((yield* drain.getStatus).phase).toBe("waiting");
        expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);
        expect(yield* Queue.size(harness.stagedQueue)).toBe(0);

        // Manual drain stages on demand even with automaticServerUpdates off.
        const manualDraining = yield* drain.startDrain;
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
        expect(manualDraining.phase).toBe("draining");
        expect(manualDraining.drain?.automatic).toBe(false);
        expect(manualDraining.downloadedAt).not.toBeNull();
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

it.effect.each([
  { label: "auto-drain disabled", automaticUpdateDrainAfterMinutes: null },
  { label: "auto-drain enabled", automaticUpdateDrainAfterMinutes: 5 },
] as const)(
  "install failure at the drain time limit reopens the gate, remembers failure, and suppresses auto retries ($label)",
  ({ automaticUpdateDrainAfterMinutes }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        failInstall: true,
        settings: {
          automaticServerUpdates: true,
          automaticUpdateDrainAfterMinutes,
          updateDrainLimitMinutes: 2,
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
        const outbox = yield* EffectOutbox.EffectOutboxV2;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-stuck",
          threadTitle: "Long Running Turn",
        });
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-held",
          threadTitle: "Held During Drain",
        });
        yield* insertRun({
          runId: "run-stuck",
          threadId: "thread-stuck",
          ordinal: 1,
          status: "running",
        });

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        if (automaticUpdateDrainAfterMinutes === null) {
          const draining = yield* drain.startDrain;
          expect(draining.phase).toBe("draining");
        } else {
          const autoDraining = yield* drain.subscribeStatus.pipe(
            Stream.filter(
              (status) => status.phase === "draining" && status.drain?.automatic === true,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust(`${automaticUpdateDrainAfterMinutes} minutes`);
          expect(Option.isSome(yield* Fiber.join(autoDraining))).toBe(true);
        }
        expect(yield* drainGate.isDraining).toBe(true);

        yield* insertMessage({
          messageId: "msg-held",
          threadId: "thread-held",
          runId: "run-held",
          createdBy: "user",
        });
        yield* insertRun({
          runId: "run-held",
          threadId: "thread-held",
          ordinal: 1,
          status: "starting",
          startedAt: null,
          userMessageId: "msg-held",
        });
        yield* outbox.enqueue([
          {
            id: "effect:held-at-deadline",
            commandId: CommandId.make("cmd:held-at-deadline"),
            threadId: ThreadId.make("thread-held"),
            request: { type: "provider-turn.start", runId: RunId.make("run-held") },
          },
        ]);
        expect(Option.isNone(yield* outbox.claimNext({ workerId: "w1", lane: "turns" }))).toBe(
          true,
        );

        // Deadline fires inside deadlineFiber and install fails: must recover without self-interrupting.
        const recoveredStatus = yield* drain.subscribeStatus.pipe(
          Stream.filter((status) => status.phase === "waiting" && status.drain === null),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 minutes");
        const recovered = Option.getOrThrow(yield* Fiber.join(recoveredStatus));
        expect(recovered.lastFailure?.reason).toBe("Preflight failed");

        expect(yield* drainGate.isDraining).toBe(false);
        const claimed = yield* outbox.claimNext({ workerId: "w1", lane: "turns" });
        expect(Option.isSome(claimed)).toBe(true);
        expect((yield* drain.cancelDrain).phase).toBe("waiting");
        // Manual drain still works after a failure.
        expect((yield* drain.startDrain).phase).toBe("draining");
        expect((yield* drain.cancelDrain).phase).toBe("waiting");

        if (automaticUpdateDrainAfterMinutes !== null) {
          // No immediate re-drain and no retry past the wait window while within failure backoff.
          yield* TestClock.adjust(`${automaticUpdateDrainAfterMinutes} minutes`);
          expect((yield* drain.getStatus).phase).toBe("waiting");
          expect(yield* drainGate.isDraining).toBe(false);
          expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);

          // No idle re-install of the same failed version when work finishes.
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-stuck'`;
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-held'`;
          yield* emitWorkEvent("thread-stuck", "run-stuck");
          yield* TestClock.adjust("200 millis");
          const idleAfterFailure = yield* drain.getStatus;
          expect(idleAfterFailure.phase).toBe("waiting");
          expect(idleAfterFailure.lastFailure?.reason).toBe("Preflight failed");
          expect(yield* drainGate.isDraining).toBe(false);
          expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);

          // A newer version clears the recorded failure and installs once idle.
          yield* Ref.set(harness.failInstallRef, false);
          yield* Ref.set(harness.releaseVersionRef, "999.0.1");
          yield* TestClock.adjust("10 minutes");
          expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.1");
          expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.1");
          expect((yield* drain.getStatus).lastFailure).toBeNull();
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("a newer release carries forward waitingSince and the automatic drain anchor", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      settings: {
        automaticServerUpdates: true,
        automaticUpdateDrainAfterMinutes: 15,
        updateDrainLimitMinutes: 10,
      },
    });
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;

      yield* seedProjectAndThread({
        projectId: "project-1",
        projectTitle: "Moorage",
        threadId: "thread-busy",
        threadTitle: "Continuous Work",
      });
      yield* insertRun({
        runId: "run-busy",
        threadId: "thread-busy",
        ordinal: 1,
        status: "running",
      });

      // T=1m: first release arrives and anchors the 15-minute auto-drain clock.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
      const firstStatus = yield* drain.getStatus;
      expect(firstStatus.waitingSince).not.toBeNull();

      // T=11m: a newer nightly arrives before the 15m wait expires.
      yield* Ref.set(harness.releaseVersionRef, "999.0.1");
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.1");
      const secondStatus = yield* drain.getStatus;
      expect(secondStatus.phase).toBe("waiting");
      expect(secondStatus.availableVersion).toBe("999.0.1");
      expect(secondStatus.waitingSince).toBe(firstStatus.waitingSince);

      // T=16m: 15m after the first release (only 5m after 999.0.1), auto-drain fires for 999.0.1.
      const autoDraining = yield* drain.subscribeStatus.pipe(
        Stream.filter((status) => status.phase === "draining"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 minutes");
      const draining = Option.getOrThrow(yield* Fiber.join(autoDraining));
      expect(draining.drain?.automatic).toBe(true);
      expect(draining.availableVersion).toBe("999.0.1");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([
  { outcome: "failure", failInstall: true },
  { outcome: "success", failInstall: false },
] as const)(
  "interrupting a caller mid-install settles cleanly in the service scope on $outcome",
  ({ failInstall }) =>
    Effect.gen(function* () {
      const installEntered = yield* Deferred.make<void>();
      const releaseInstall = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        failInstall,
        settings: {
          automaticServerUpdates: false,
        },
        onInstallStart: () =>
          Deferred.succeed(installEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseInstall)),
          ),
      });
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
        const outbox = yield* EffectOutbox.EffectOutboxV2;

        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId: "thread-held-disconnect",
          threadTitle: "Held During Disconnect",
        });
        const learned = yield* drain.subscribeStatus.pipe(
          Stream.filter(
            (status) => status.phase === "waiting" && status.availableVersion === "999.0.0",
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 minute");
        expect(Option.isSome(yield* Fiber.join(learned))).toBe(true);

        const callerFiber = yield* drain.installNow.pipe(Effect.forkChild);
        yield* Deferred.await(installEntered);
        expect(yield* drainGate.isDraining).toBe(true);
        expect((yield* drain.getStatus).phase).toBe("installing");

        yield* insertRun({
          runId: "run-held-disconnect",
          threadId: "thread-held-disconnect",
          ordinal: 1,
          status: "starting",
          startedAt: null,
        });
        yield* outbox.enqueue([
          {
            id: "effect:held-disconnect",
            commandId: CommandId.make("cmd:held-disconnect"),
            threadId: ThreadId.make("thread-held-disconnect"),
            request: { type: "provider-turn.start", runId: RunId.make("run-held-disconnect") },
          },
        ]);

        // Simulate RPC client disconnect interrupting the request fiber.
        yield* Fiber.interrupt(callerFiber);
        expect(yield* drainGate.isDraining).toBe(true);

        const recovered = yield* drain.subscribeStatus.pipe(
          Stream.filter((status) => status.phase === "waiting"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseInstall, undefined);

        if (failInstall) {
          expect(Option.isSome(yield* Fiber.join(recovered))).toBe(true);
          expect(yield* drainGate.isDraining).toBe(false);
          expect(Option.isSome(yield* outbox.claimNext({ workerId: "w1", lane: "turns" }))).toBe(
            true,
          );
        } else {
          expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
          expect(yield* drainGate.isDraining).toBe(true);
          yield* TestClock.adjust("3 minutes");
          expect(Option.isSome(yield* Fiber.join(recovered))).toBe(true);
          expect(yield* drainGate.isDraining).toBe(false);
          expect((yield* drain.getStatus).phase).toBe("waiting");
        }
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "closing the service scope mid-preflight keeps the admission gate closed for shutdown",
  () =>
    Effect.gen(function* () {
      const installEntered = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        settings: { automaticServerUpdates: false },
        onInstallStart: () =>
          Deferred.succeed(installEntered, undefined).pipe(Effect.andThen(Effect.never)),
      });
      yield* Effect.gen(function* () {
        const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
        const serviceScope = yield* Scope.make();
        const built = yield* Layer.buildWithScope(ServerUpdateDrain.layer, serviceScope);
        const service = Context.get(built, ServerUpdateDrain.ServerUpdateDrain);

        yield* service.update({ targetVersion: "999.0.0" }).pipe(Effect.forkChild);
        yield* Deferred.await(installEntered);
        expect(yield* drainGate.isDraining).toBe(true);

        // Shutting down interrupts installFiber via scope close: gate must stay closed.
        yield* Scope.close(serviceScope, Exit.void);
        expect(yield* drainGate.isDraining).toBe(true);
      }).pipe(Effect.provide(harness.depsLayer));
    }),
);

it.effect(
  "install watchdog waits while launcher service state is still pending and reopens once cleared or at the 30-minute ceiling",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
        yield* Queue.takeAll(harness.stateFileReads);

        // Launcher marks the update pending in service-state.json while copying the DB online.
        yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
        const pendingState = {
          protocol: 4,
          activeVersion: "0.1.0",
          update: {
            id: "update-pending-1",
            fromVersion: "0.1.0",
            targetVersion: "999.0.0",
            dbPath: "/tmp/statev2.sqlite",
            status: "pending",
          },
        };
        yield* fs.writeFileString(statePath, JSON.stringify(pendingState));

        const status = yield* drain.startDrain;
        expect(status.phase).toBe("installing");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
        expect(yield* drainGate.isDraining).toBe(true);

        // Past the initial 3-minute window (e.g. slow ext4 DB copy), gate stays shut while pending.
        yield* TestClock.adjust("3 minutes");
        yield* Queue.take(harness.stateFileReads);
        expect(yield* drainGate.isDraining).toBe(true);
        expect((yield* drain.getStatus).phase).toBe("installing");

        yield* TestClock.adjust("3 minutes");
        yield* Queue.take(harness.stateFileReads);
        expect(yield* drainGate.isDraining).toBe(true);
        expect((yield* drain.getStatus).phase).toBe("installing");

        // Once the launcher clears pending status, the next watchdog tick reopens the gate.
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            ...pendingState,
            update: { ...pendingState.update, status: "failed", reason: "db-backup-failed" },
          }),
        );
        const reopenedOnFailure = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.phase === "waiting"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 minutes");
        expect(Option.isSome(yield* Fiber.join(reopenedOnFailure))).toBe(true);
        expect(yield* drainGate.isDraining).toBe(false);
        const afterLauncherFail = yield* drain.getStatus;
        expect(afterLauncherFail.phase).toBe("waiting");
        expect(afterLauncherFail.lastFailure?.reason).toBe(
          "the database could not be copied first, so nothing was changed.",
        );

        // If pending never clears (hung launcher), the 30-minute ceiling reopens the gate anyway.
        yield* fs.writeFileString(statePath, JSON.stringify(pendingState));
        yield* Queue.takeAll(harness.stateFileReads);
        expect((yield* drain.startDrain).phase).toBe("installing");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
        yield* TestClock.adjust("27 minutes");
        yield* Queue.take(harness.stateFileReads);
        expect(yield* drainGate.isDraining).toBe(true);

        const reopenedAtCeiling = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.phase === "waiting"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 minutes");
        expect(Option.isSome(yield* Fiber.join(reopenedAtCeiling))).toBe(true);
        expect(yield* drainGate.isDraining).toBe(false);
        expect((yield* drain.getStatus).phase).toBe("waiting");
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

        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        // Idle server: startDrain installs immediately and arms the watchdog.
        const status = yield* drain.startDrain;
        expect(status.phase).toBe("installing");
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
        expect(yield* drainGate.isDraining).toBe(true);

        // Launcher accepted the install but process never exited: after 3 minutes watchdog recovers.
        const reopened = yield* drain.subscribeStatus.pipe(
          Stream.filter((next) => next.phase === "waiting"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 minutes");
        expect(Option.isSome(yield* Fiber.join(reopened))).toBe(true);
        expect(yield* drainGate.isDraining).toBe(false);
        expect((yield* drain.getStatus).phase).toBe("waiting");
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

/** A running turn, a drain that waits for it, and a message on another thread that the drain holds. */
const seedHeldMessage = Effect.fn(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  for (const threadId of ["thread-busy", "thread-held"]) {
    yield* seedProjectAndThread({
      projectId: "project-1",
      projectTitle: "Moorage",
      threadId,
      threadTitle: threadId,
    });
  }
  yield* insertRun({ runId: "run-busy", threadId: "thread-busy", ordinal: 1, status: "running" });
  yield* insertMessage({ messageId: "msg-held", threadId: "thread-held", runId: "run-held" });
  yield* insertRun({
    runId: "run-held",
    threadId: "thread-held",
    ordinal: 1,
    status: "starting",
    startedAt: null,
    userMessageId: "msg-held",
  });
  yield* outbox.enqueue([
    {
      id: "effect:held",
      commandId: CommandId.make("cmd:held"),
      threadId: ThreadId.make("thread-held"),
      request: { type: "provider-turn.start", runId: RunId.make("run-held") },
    },
  ]);
});

it.effect("an update waits for Claude's agents that work on after their turn, and lists them", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const listed = drain.getStatus.pipe(
        Effect.map((status) =>
          status.backgroundTasks.map(({ taskId, kind, label, runId, threadTitle }) => ({
            taskId,
            kind,
            label,
            runId,
            threadTitle,
          })),
        ),
      );
      for (const [threadId, threadTitle] of [
        ["thread-parent", "Ship the release"],
        ["thread-agent", "Check the migration"],
        ["thread-nested", "Read the logs"],
      ] as const) {
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId,
          threadTitle,
        });
      }
      yield* insertRun({
        runId: "run-parent",
        threadId: "thread-parent",
        ordinal: 1,
        status: "running",
      });
      yield* insertClaudeAgent({
        agentId: "agent",
        threadId: "thread-parent",
        runId: "run-parent",
        childThreadId: "thread-agent",
        title: "Check the migration",
      });
      yield* insertClaudeAgent({
        agentId: "nested",
        threadId: "thread-agent",
        runId: null,
        childThreadId: "thread-nested",
        title: "Read the logs",
      });
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

      // The running turn holds up the update for the agents it started.
      expect((yield* drain.startDrain).runningTurns).toHaveLength(1);
      expect(yield* listed).toEqual([]);

      // The turn asks a person something, which alone would not hold up the update.
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'waiting' WHERE run_id = 'run-parent'`;
      expect((yield* listed).map(({ taskId }) => taskId)).toEqual(["agent"]);

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-parent'`;
      yield* emitWorkEvent("thread-parent", "run-parent");
      yield* TestClock.adjust("200 millis");
      expect(yield* listed).toEqual([
        {
          taskId: "agent",
          kind: "subagent",
          label: "Check the migration",
          runId: RunId.make("run-parent"),
          threadTitle: "Ship the release",
        },
      ]);

      yield* finishClaudeAgent("agent", "thread-parent");
      yield* TestClock.adjust("200 millis");
      expect((yield* listed).map(({ taskId }) => taskId)).toEqual(["nested"]);
      expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);

      yield* finishClaudeAgent("nested", "thread-agent");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a drain lets held messages start on the next server, until long after it ended", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ settings: { updateDrainLimitMinutes: 10 } });
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const hold = yield* UpdateDrainHold.UpdateDrainHold;
      yield* seedHeldMessage();
      yield* TestClock.adjust("1 minute");
      yield* Queue.take(harness.stagedQueue);
      expect(yield* hold.isHeld).toBe(false);

      yield* drain.startDrain;
      expect(yield* hold.isHeld).toBe(true);
      yield* drain.cancelDrain;
      expect(yield* hold.isHeld).toBe(false);

      yield* drain.startDrain;
      yield* TestClock.adjust("10 minutes");
      yield* Queue.take(harness.fullUpdateCalls);
      expect(yield* hold.isHeld).toBe(true);
    }).pipe(Effect.provide(harness.layer));

    yield* Effect.gen(function* () {
      const hold = yield* UpdateDrainHold.UpdateDrainHold;
      yield* hold.holdUntil(yield* DateTime.now);
      yield* TestClock.adjust("3 days");
      expect(yield* hold.isHeld).toBe(false);
    }).pipe(Effect.provide(UpdateDrainHold.layerMemory));
  }),
);

it.effect("Send now starts one thread's message while the drain goes on and waits for it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* seedHeldMessage();
      yield* TestClock.adjust("1 minute");
      yield* Queue.take(harness.stagedQueue);
      yield* drain.startDrain;
      expect(Option.isNone(yield* outbox.claimNext({ workerId: "w", lane: "turns" }))).toBe(true);

      const sent = yield* drain.sendNow(ThreadId.make("thread-held"));
      expect(sent.phase).toBe("draining");
      expect(sent.waiting).toEqual([]);
      expect(sent.runningTurns.map((turn) => turn.runId)).toContain("run-held");
      const claimed = yield* outbox.claimNext({ workerId: "w", lane: "turns" });
      expect(Option.getOrThrow(claimed).id).toBe("effect:held");

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-busy'`;
      yield* emitWorkEvent("thread-busy", "run-busy");
      yield* TestClock.adjust("200 millis");
      expect((yield* drain.getStatus).phase).toBe("draining");
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-held'`;
      yield* emitWorkEvent("thread-held", "run-held");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a restart under way goes on, and Send now leaves a thread that cannot start alone", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* seedHeldMessage();
      for (const threadId of ["thread-restart", "thread-blocked"]) {
        yield* seedProjectAndThread({
          projectId: "project-1",
          projectTitle: "Moorage",
          threadId,
          threadTitle: threadId,
        });
      }
      yield* insertRun({
        runId: "run-queued",
        threadId: "thread-busy",
        ordinal: 2,
        status: "queued",
      });
      yield* insertRun({
        runId: "run-restart",
        threadId: "thread-restart",
        ordinal: 1,
        status: "starting",
      });
      yield* insertRun({
        runId: "run-paused",
        threadId: "thread-blocked",
        ordinal: 1,
        status: "waiting",
      });
      yield* insertRun({
        runId: "run-behind",
        threadId: "thread-blocked",
        ordinal: 2,
        status: "queued",
      });
      yield* outbox.enqueue([
        {
          id: "effect:restart",
          commandId: CommandId.make("cmd:restart"),
          threadId: ThreadId.make("thread-restart"),
          request: {
            type: "provider-turn.restart",
            runId: RunId.make("run-restart"),
            providerSessionId: ProviderSessionId.make("session"),
            providerThreadId: ProviderThreadId.make("provider-thread"),
            providerTurnId: ProviderTurnId.make("turn"),
            interruptedAttemptId: RunAttemptId.make("attempt"),
          },
        },
      ]);
      yield* TestClock.adjust("1 minute");
      yield* Queue.take(harness.stagedQueue);
      const begun = yield* drain.startDrain;
      expect(begun.runningTurns.map((turn) => turn.runId)).toContain("run-restart");
      const restarted = yield* outbox.claimNext({ workerId: "w", lane: "turns" });
      expect(Option.getOrThrow(restarted).id).toBe("effect:restart");
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-restart'`;

      yield* drain.sendNow(ThreadId.make("thread-blocked"));
      const status = yield* drain.sendNow(ThreadId.make("thread-busy"));
      expect(Object.fromEntries(status.waiting.map((item) => [item.runId, item.sending]))).toEqual({
        "run-held": "held",
        "run-queued": "sent",
        "run-behind": "blocked",
      });
      const summary = Option.getOrThrow(yield* drain.subscribeSummary.pipe(Stream.runHead));
      expect(summary.waitingThreadIds).toEqual(["thread-held", "thread-blocked"]);
      expect(summary.sendNowThreadIds).toEqual(["thread-held"]);
      // The turn ends before its thread takes up the message: the update still waits for it.
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-busy'`;
      yield* emitWorkEvent("thread-busy", "run-busy");
      yield* TestClock.adjust("200 millis");
      expect((yield* drain.getStatus).phase).toBe("draining");
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-queued'`;
      yield* emitWorkEvent("thread-busy", "run-queued");
      yield* TestClock.adjust("200 millis");
      expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a release that arrives during a drain is installed, with automatic updates off", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      settings: { automaticServerUpdates: false, updateDrainLimitMinutes: 30 },
    });
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      yield* seedHeldMessage();
      const learned = yield* drain.subscribeStatus.pipe(
        Stream.filter((status) => status.availableVersion !== null),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(learned);
      yield* drain.startDrain;
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

      yield* Ref.set(harness.releaseVersionRef, "999.0.1");
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.1");
      yield* TestClock.adjust("20 minutes");
      expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.1");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "a release that refuses this server is downloaded once, and offered only if it may help",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const refused = yield* ServerSelfUpdate.RefusedUpdates;
        const reason = "This database is newer than the release supports.";
        const refuses = (version: string, untilRestart: boolean) =>
          Effect.gen(function* () {
            yield* Ref.set(harness.releaseVersionRef, version);
            yield* Ref.set(
              harness.failStagingRef,
              new ServerSelfUpdateError({
                reason,
                cause: new PinnedRuntimePreflightBlockedError({ version, reason, untilRestart }),
              }),
            );
            const failed = yield* drain.subscribeStatus.pipe(
              Stream.filter((status) => status.lastFailure?.version === version),
              Stream.runHead,
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            yield* TestClock.adjust("10 minutes");
            expect(yield* Queue.take(harness.stagedQueue)).toBe(version);
            const status = Option.getOrThrow(yield* Fiber.join(failed));
            expect(status.lastFailure?.reason).toBe(reason);
            yield* TestClock.adjust("1 day");
            yield* twoMoreChecks(harness.stateFileReads);
            expect(yield* Queue.size(harness.stagedQueue)).toBe(0);
            return status;
          });

        const lasting = yield* refuses("999.0.0", true);
        expect([lasting.phase, lasting.availableVersion]).toEqual(["idle", null]);
        const refusals = [{ targetVersion: "999.0.0", reason }];
        expect(yield* SubscriptionRef.get(refused)).toEqual(refusals);

        const passing = yield* refuses("999.0.1", false);
        expect([passing.phase, passing.availableVersion]).toEqual(["waiting", "999.0.1"]);
        expect(yield* SubscriptionRef.get(refused)).toEqual(refusals);

        // The other one is the newest again, as when a release is taken back.
        yield* Ref.set(harness.releaseVersionRef, "999.0.0");
        yield* twoMoreChecks(harness.stateFileReads);
        expect(yield* Queue.size(harness.stagedQueue)).toBe(0);
        expect((yield* drain.getStatus).availableVersion).toBe("999.0.1");
        const asked = yield* Effect.exit(drain.update({ targetVersion: "999.0.0" }));
        expect(Exit.isFailure(asked)).toBe(true);
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");

        yield* Ref.set(harness.failStagingRef, null);
        yield* drain.installNow;
        expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.1");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("a refused release and one that fails to install do not make each other try again", () =>
  Effect.gen(function* () {
    const tries = yield* Queue.unbounded<string>();
    const harness = yield* makeHarness({
      failInstall: true,
      onInstallStart: () => Queue.offer(tries, "install").pipe(Effect.asVoid),
    });
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const failureOf = (version: string) =>
        drain.subscribeStatus.pipe(
          Stream.filter(({ lastFailure }) => lastFailure?.version === version),
          Stream.runHead,
          Effect.forkChild,
        );
      const failed = yield* failureOf("999.0.0");
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(failed);
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
      expect(yield* Queue.take(tries)).toBe("install");

      const reason = "This service cannot run it.";
      const cause = new PinnedRuntimePreflightBlockedError({
        version: "999.0.1",
        reason,
        untilRestart: true,
      });
      yield* Ref.set(harness.releaseVersionRef, "999.0.1");
      yield* Ref.set(harness.failStagingRef, new ServerSelfUpdateError({ reason, cause }));
      const refused = yield* failureOf("999.0.1");
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 minutes");
      yield* Fiber.join(refused);
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.1");

      // The older one still waits for its next try, also when work ends.
      yield* emitWorkEvent("thread-1", "run-1");
      yield* twoMoreChecks(harness.stateFileReads);
      expect(yield* Queue.size(tries)).toBe(0);
      // Its failure is now the last one, which must not bring the refused one back.
      expect(Exit.isFailure(yield* Effect.exit(drain.installNow))).toBe(true);
      expect(yield* Queue.take(tries)).toBe("install");
      yield* twoMoreChecks(harness.stateFileReads);
      expect(yield* Queue.size(harness.stagedQueue)).toBe(0);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect(
  "a new download removes old ones, but never what runs or what an update goes back to",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Duration.toMillis("1 day"));
      const removed = yield* Deferred.make<unknown>();
      const cleanup = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "Removed unused t3 runtimes.") {
          Deferred.doneUnsafe(removed, Effect.succeed(message[1]));
        }
      });
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const running = (yield* drain.getStatus).currentVersion;
        const versions = path.join(config.baseDir, "runtime", "versions");
        for (const version of ["0.0.1", "0.0.2", "0.0.3", running, "999.0.0"]) {
          const installed = path.join(versions, version, ".install-complete");
          yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
          yield* fs.writeFileString(installed, `${version}\n`);
          yield* fs.utimes(installed, 0, 0);
        }
        yield* fs.writeFileString(
          path.join(config.baseDir, "runtime", SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: 4,
            activeVersion: "0.0.3",
            update: {
              id: "update-1",
              fromVersion: "0.0.3",
              targetVersion: running,
              dbPath: "/tmp/statev2.sqlite",
              status: "pending",
            },
          }),
        );
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
        expect(yield* Deferred.await(removed)).toEqual({ versions: ["0.0.1", "0.0.2"] });
        const left = yield* fs.readDirectory(versions);
        expect(left.toSorted()).toEqual(["0.0.3", running, "999.0.0"].toSorted());
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(Logger.layer([cleanup])))));
    }),
);

it.effect("a release that was undone here is tried again only by a person", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* fs.writeFileString(
        statePath,
        JSON.stringify({
          protocol: 4,
          activeVersion: "0.1.0",
          update: {
            id: "update-1",
            fromVersion: "0.1.0",
            targetVersion: "999.0.0",
            dbPath: "/tmp/statev2.sqlite",
            status: "rolled-back",
            reason: "candidate-exited:1",
          },
        }),
      );
      const failed = yield* drain.subscribeStatus.pipe(
        Stream.filter((status) => status.lastFailure !== null),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      expect(Option.getOrThrow(yield* Fiber.join(failed)).lastFailure?.reason).toBe(
        "the new version did not start, so the update was undone.",
      );

      // A try by hand that only fails to download must not hand the version back to the server.
      yield* Ref.set(harness.failStagingRef, new ServerSelfUpdateError({ reason: "Offline." }));
      expect(Exit.isFailure(yield* Effect.exit(drain.installNow))).toBe(true);
      expect(yield* Queue.take(harness.stagedQueue)).toBe("999.0.0");
      yield* Ref.set(harness.failStagingRef, null);
      yield* TestClock.adjust("1 day");
      expect(yield* Queue.size(harness.stagedQueue)).toBe(0);

      // Nor may one the launcher took and then gave up on.
      const waitsAgain = yield* drain.subscribeStatus.pipe(
        Stream.dropUntil((status) => status.phase === "installing"),
        Stream.filter((status) => status.phase === "waiting"),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* drain.installNow;
      expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.0");
      yield* TestClock.adjust("3 minutes");
      yield* Fiber.join(waitsAgain);
      yield* TestClock.adjust("1 day");
      expect(yield* Queue.size(harness.fullUpdateCalls)).toBe(0);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a release that comes up while an older one downloads is the one installed", () =>
  Effect.gen(function* () {
    const downloading = yield* Deferred.make<void>();
    const finishDownload = yield* Deferred.make<void>();
    const harness = yield* makeHarness({
      settings: { automaticServerUpdates: false },
      onStage: (version) =>
        version === "999.0.0"
          ? Deferred.succeed(downloading, undefined).pipe(
              Effect.andThen(Deferred.await(finishDownload)),
            )
          : Effect.void,
    });
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const offered = (version: string) =>
        drain.subscribeStatus.pipe(
          Stream.filter((status) => status.availableVersion === version),
          Stream.runHead,
          Effect.forkChild,
        );
      const first = yield* offered("999.0.0");
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(first);
      const installing = yield* drain.startDrain.pipe(Effect.forkChild);
      yield* Deferred.await(downloading);
      yield* Ref.set(harness.releaseVersionRef, "999.0.1");
      const second = yield* offered("999.0.1");
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 minutes");
      yield* Fiber.join(second);
      yield* Deferred.succeed(finishDownload, undefined);
      yield* Fiber.join(installing);
      expect(yield* Queue.take(harness.fullUpdateCalls)).toBe("999.0.1");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("an update a client asks for by version holds new turns while it installs", () =>
  Effect.gen(function* () {
    const installing = yield* Deferred.make<void>();
    const finishInstall = yield* Deferred.make<void>();
    const harness = yield* makeHarness({
      settings: { automaticServerUpdates: false },
      onInstallStart: () =>
        Deferred.succeed(installing, undefined).pipe(Effect.andThen(Deferred.await(finishInstall))),
    });
    yield* Effect.gen(function* () {
      const drain = yield* ServerUpdateDrain.ServerUpdateDrain;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const hold = yield* UpdateDrainHold.UpdateDrainHold;
      yield* seedHeldMessage();
      const request = { targetVersion: "998.0.0", targetDatabaseMigration: 7 };
      const updating = yield* drain.update(request).pipe(Effect.forkChild);
      yield* Deferred.await(installing);
      expect(yield* Queue.take(harness.stagedQueue)).toBe("998.0.0");
      expect(Option.isNone(yield* outbox.claimNext({ workerId: "w", lane: "turns" }))).toBe(true);
      expect(yield* hold.isHeld).toBe(true);
      expect((yield* drain.getStatus).waiting.map((item) => item.runId)).toEqual(["run-held"]);
      yield* Deferred.succeed(finishInstall, undefined);
      yield* Fiber.join(updating);
      expect(yield* Ref.get(harness.updateRequests)).toEqual([request]);
    }).pipe(Effect.provide(harness.layer));
  }),
);
