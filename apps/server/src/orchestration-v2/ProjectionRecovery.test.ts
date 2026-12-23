import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as UpdateDrainGate from "./UpdateDrainGate.ts";
import * as UpdateDrainHeldStore from "./UpdateDrainHeldStore.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  EffectOutbox.layer.pipe(Layer.provide(UpdateDrainGate.layer)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const layerRecoveryTest = ProviderRuntimeRecovery.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          EffectOutbox.layer.pipe(Layer.provide(UpdateDrainGate.layer)),
          IdAllocator.layer,
          UpdateDrainGate.layer,
          UpdateDrainHeldStore.layerMemory(),
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(NodeCrypto.layerSecureRandom),
);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:recovery:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:recovery"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = overrides.ordinal ?? 1;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

it.effect.each(["startup", "shutdown"] as const)(
  "%s cancels queued buffered wakes and holds durable messages",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const bufferedThreads = [] as ThreadId[];
      const durableThreads = [] as ThreadId[];
      for (const kind of ["buffered", "user", "notification", "delegated"] as const) {
        const threadId = yield* createThread(`wake:${trigger}:${kind}`);
        const buffered = kind === "buffered";
        (buffered ? bufferedThreads : durableThreads).push(threadId);
        const messageId = MessageId.make(`message:${threadId}`);
        const runId = yield* createRun(threadId, "queued", {
          userMessageId: messageId,
          startedAt: null,
          queuePosition: 1,
        });
        yield* createRun(threadId, "completed", { ordinal: 2 });
        yield* projections.apply({
          id: EventId.make(`message:${threadId}`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Queued work",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: kind === "user" ? "user" : "agent",
            creationSource: buffered ? "provider" : "server",
            ...(kind === "user" || kind === "delegated"
              ? {}
              : {
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: "updated" as const,
                    summary: "Background activity updated",
                  },
                }),
            ...(kind === "delegated"
              ? { delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] } }
              : {}),
          },
        });
      }
      assert.deepEqual(
        new Set(yield* projections.getRecoveryThreadIds("runtime")),
        new Set([...bufferedThreads, ...durableThreads]),
      );
      const summary = yield* recovery.reconcile(trigger);
      assert.equal(summary.terminalizedRuns, 1);
      for (const threadId of bufferedThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "cancelled");
        assert.isNotNull(projection.runs[0]?.completedAt);
        assert.isNull(projection.runs[0]?.queuePosition);
        assert.equal(projection.runs[1]?.status, "completed");
      }
      for (const threadId of durableThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "queued");
        assert.isTrue(projection.runs[0]?.queueHeld);
      }
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect.each(["startup", "shutdown"] as const)(
  "stops a detached session and its orphaned active provider thread on %s",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const threadId = yield* createThread("detached-session", { settledAt: now });
      yield* createRun(threadId, "completed");
      const providerSessionId = ProviderSessionId.make("session:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:attached"),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:detached"),
        type: "provider-session.detached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now, reason: "Thread settled." },
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [threadId]);

      yield* TestClock.adjust("60 days");
      const summary = yield* recovery.reconcile(trigger);

      assert.equal(summary.stoppedSessions, 1);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_projection_provider_sessions
      WHERE provider_session_id = ${providerSessionId}
    `;
      assert.deepEqual(rows, [{ status: "stopped" }]);
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.providerThreads[0]?.status, "idle");
      assert.deepEqual(projection.providerThreads[0]?.updatedAt, DateTime.add(now, { days: 60 }));
      // Nothing ran, so the settled thread keeps its place in recency order.
      assert.deepEqual(projection.thread.updatedAt, now);
      assert.deepEqual(projection.updatedAt, now);
      assert.deepEqual((yield* projections.getThreadShell(threadId))?.updatedAt, now);
      const eventStore = yield* EventStore.EventStoreV2;
      const sequence = yield* eventStore.latestSequence();
      // A projection rebuilt from the log has to skip the same bumps.
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(
        stored.map(({ event }) => [event.type, event.cleanup]),
        [
          ["provider-thread.updated", true],
          ["provider-session.updated", true],
        ],
      );
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
      yield* recovery.reconcile(trigger);
      assert.equal(yield* eventStore.latestSequence(), sequence);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("selects unfinished recovery work without reading settled thread histories", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let index = 0; index < 600; index += 1) {
      yield* createRun(yield* createThread(`settled-${index}`), "completed");
    }
    const queued = yield* createThread("queued");
    const archived = yield* createThread("archived", { archivedAt: now });
    const deleted = yield* createThread("deleted", { deletedAt: now });
    const blocked = yield* createThread("blocked");
    yield* createRun(queued, "completed");
    for (const threadId of [queued, archived, deleted, blocked]) {
      yield* createRun(threadId, "queued", threadId === queued ? { ordinal: 2 } : {});
    }
    yield* createRun(blocked, "waiting", { ordinal: 2 });
    const background = yield* createThread("background");
    yield* createRun(background, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:background"),
      type: "turn-item.updated",
      threadId: background,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:background"),
        threadId: background,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        toolName: "background",
        input: null,
        output: null,
      },
    });
    const outboxOnly = yield* createThread("outbox-only");
    const unread = yield* createThread("unread-launch");
    const finishedRun = yield* createRun(unread, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:unread-launch"),
      type: "turn-item.updated",
      threadId: unread,
      runId: finishedRun,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:unread-launch"),
        threadId: unread,
        runId: finishedRun,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        type: "notification",
        source: { kind: "system", launchedThreadId: queued },
        outcome: "completed",
        summary: "Launched thread completed",
        status: "pending",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* outbox.enqueue([
      {
        id: "effect:recovery:outbox-only",
        commandId: CommandId.make("command:recovery:outbox-only"),
        threadId: outboxOnly,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-only") },
      },
    ]);
    const requestOnly = yield* createThread("request-only");
    yield* projections.apply({
      id: EventId.make("event:recovery:request-only"),
      type: "runtime-request.updated",
      threadId: requestOnly,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:recovery:pending"),
        nodeId: NodeId.make("node:recovery:request"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const delivery = yield* createThread("delivery", { archivedAt: now });
    yield* createRun(delivery, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("message:delivery"), taskIds: [] },
      },
    });

    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${ThreadId.make("thread:recovery:settled-599")}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${queued} AND ordinal = 1
    `;
    for (const [kind, expected, ...indexes] of [
      [
        "runtime",
        [archived, background, blocked, outboxOnly, queued, requestOnly],
        "nodes_live_idx",
        "runs_recovery_idx",
        "provider_threads_pending_tasks_idx",
        "subagents_settled_idx",
      ],
      ["queued-runs", [queued], "runs_recovery_idx"],
      ["restart-continuations", [], "turn_items_recovery_idx", "runs_recovery_idx"],
      ["unread-steers", [unread], "turn_items_active_run_idx"],
      ["delegated-completions", [delivery], "runs_delegated_delivery_idx"],
      [
        "subagent-results",
        [],
        "threads_subagent_result_idx",
        "runs_delegated_task_idx",
        "context_transfers_subagent_result_idx",
      ],
    ] as const) {
      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const observe: Statement.Transformer = (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      };
      assert.deepEqual(
        yield* projections
          .getRecoveryThreadIds(kind)
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
        expected,
      );
      const [query, params] = statements[0]!;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      for (const index of indexes) {
        assert.isTrue(
          plan.some((row) => row.detail.includes(index)),
          `Expected ${kind} to use ${index}. Plan was ${JSON.stringify(plan)}`,
        );
      }
    }
    const recoveryState = yield* projections.getRuntimeRecoveryProjection(queued);
    assert.deepEqual(
      recoveryState.runs.map((run) => run.id),
      [RunId.make(`run:${queued}:2`)],
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), [
      queued,
      ThreadId.make("thread:recovery:settled-599"),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers terminal subagent results until their cross-thread transfer exists", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parent = yield* createThread("subagent-parent");
    const children: Array<ThreadId> = [];
    for (const name of ["terminal", "archived", "deleted", "running", "held", "queued"]) {
      const child = yield* createThread(`subagent-${name}`, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        archivedAt: name === "archived" ? now : null,
        deletedAt: name === "deleted" ? now : null,
      });
      yield* createRun(child, name === "running" ? "running" : "completed");
      if (name === "held" || name === "queued") {
        yield* createRun(child, "queued", {
          ordinal: 2,
          startedAt: null,
          ...(name === "held" ? { queueHeld: true } : {}),
        });
      }
      children.push(child);
    }
    const terminalChildren = new Set([children[0]!, children[1]!, children[4]!]);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      terminalChildren,
    );

    const completed = children[0]!;
    const transferId = ContextTransferId.make("transfer:recovery:subagent-result");
    yield* projections.apply({
      id: EventId.make("event:recovery:subagent-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: transferId,
        type: "subagent_result",
        sourceThreadId: completed,
        targetThreadId: parent,
        sourcePoint: { threadId: completed },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    const archivedChild = children[1];
    assert.isDefined(archivedChild);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([archivedChild, children[4]!]),
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_context_transfers SET payload_json = '{}'
      WHERE context_transfer_id = ${transferId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([parent, completed]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers only recorded follow-up results with SQLite projections", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parent = yield* createThread("followup-parent");
    const child = yield* createThread("followup-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      forkedFrom: { type: "node", nodeId: NodeId.make("node:original") },
    });
    const originalRunId = yield* createRun(child, "completed");
    yield* projections.apply({
      id: EventId.make("event:original-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make("transfer:original-result"),
        type: "subagent_result",
        sourceThreadId: child,
        targetThreadId: parent,
        sourcePoint: { threadId: child, runId: originalRunId },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    yield* createRun(child, "completed", { ordinal: 2 });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const taskId = NodeId.make("node:followup");
    yield* createRun(child, "completed", { ordinal: 3, delegatedTaskId: taskId });
    yield* createRun(child, "running", { ordinal: 4 });
    const task = {
      id: taskId,
      threadId: parent,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: child,
      nativeTaskRef: null,
      prompt: "Check the follow-up.",
      title: null,
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("event:followup-task"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: task,
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), [child]);
    yield* projections.apply({
      id: EventId.make("event:followup-settled"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Follow-up result.", completedAt: now },
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("includes shared sessions and provider-owned background rosters in recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const first = yield* createThread("shared-first");
    const second = yield* createThread("shared-second", { archivedAt: now });
    const idleShared = [first, second];
    const sharedWork = yield* createThread("shared-work");
    const providerSessionId = ProviderSessionId.make("session:recovery:shared");
    for (const threadId of [...idleShared, sharedWork]) {
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    yield* projections.apply({
      id: EventId.make("event:recovery:shared-work"),
      type: "provider-thread.updated",
      threadId: sharedWork,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:shared-work"),
        appThreadId: sharedWork,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native:shared-work", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "awaited", description: "Awaited subagent", kind: "subagent" },
        ],
      },
    });
    const roster = yield* createThread("roster");
    yield* projections.apply({
      id: EventId.make("event:recovery:roster"),
      type: "provider-thread.updated",
      threadId: roster,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:roster"),
        appThreadId: roster,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "background", description: "Still running", kind: "command" },
        ],
      },
    });
    const prepared = yield* createThread("prepared-continuation");
    const preparedSessionId = ProviderSessionId.make("session:recovery:prepared");
    const preparedProviderThreadId = ProviderThreadId.make("provider-thread:recovery:prepared");
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-session"),
      type: "provider-session.attached",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedSessionId,
        driver,
        providerInstanceId,
        status: "stopped",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-thread"),
      type: "provider-thread.updated",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedProviderThreadId,
        appThreadId: prepared,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: preparedSessionId,
        nativeThreadRef: { driver, nativeId: "native:prepared", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const preparedRunId = yield* createRun(prepared, "starting", {
      providerThreadId: preparedProviderThreadId,
      restartContinuationOfRunId: RunId.make("run:recovery:source"),
    });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("restart-continuations")),
      new Set([sharedWork, prepared]),
    );
    // One idle bound thread stops the shared session; the rest have nothing to recover.
    const runtime = yield* projections.getRecoveryThreadIds("runtime");
    assert.deepEqual(
      new Set(runtime.filter((threadId) => !idleShared.includes(threadId))),
      new Set([sharedWork, roster, prepared]),
    );
    assert.equal(runtime.filter((threadId) => idleShared.includes(threadId)).length, 1);
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", { include: [] }),
      [],
    );
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", {
        exclude: ["project:recovery"],
      }),
      [],
    );
    assert.deepEqual(
      new Set(
        yield* projections.getRecoveryThreadIds("restart-continuations", {
          include: ["project:recovery"],
        }),
      ),
      new Set([sharedWork, prepared]),
    );
    const preparedState = yield* projections.getRuntimeRecoveryProjection(prepared);
    assert.deepEqual(
      preparedState.providerSessions.map((session) => session.id),
      [preparedSessionId],
    );
    assert.equal(restartContinuationRun(preparedState, yield* DateTime.now)?.id, preparedRunId);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{}'
      WHERE provider_session_id = ${providerSessionId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([...idleShared, sharedWork]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds streaming recovery reads by candidate runs and preserves message ordering", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("streaming");
    const other = yield* createThread("streaming-other");
    const empty = yield* createThread("streaming-empty");
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT message.payload_json")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    const expected: MessageId[] = [];
    const statuses = [
      "queued",
      "preparing",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "rolled_back",
      "failed",
      "cancelled",
    ] as const;
    for (const [index, status] of statuses.entries()) {
      const runId = yield* createRun(threadId, status, { ordinal: index + 1 });
      for (const suffix of ["b", "a", "settled", "wrong-thread"]) {
        const id = MessageId.make(`message:streaming:${index}:${suffix}`);
        const streaming = suffix !== "settled";
        const messageThread = suffix === "wrong-thread" ? other : threadId;
        const createdAt = DateTime.add(now, { seconds: -index });
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId: messageThread,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId: messageThread,
            runId,
            nodeId: null,
            role: "assistant",
            text: id,
            attachments: [],
            streaming,
            createdAt,
            updatedAt: now,
            createdBy: "agent",
            creationSource: "provider",
          },
        });
      }
      if (index < 5)
        expected.unshift(
          MessageId.make(`message:streaming:${index}:a`),
          MessageId.make(`message:streaming:${index}:b`),
        );
    }
    const foreignRun = yield* createRun(other, "running");
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('foreign-run', ${threadId}, ${foreignRun}, 'assistant', 1, '', '', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('old-history', ${empty}, NULL, 'assistant', 1, '', '', '{}')
    `;
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(
      projection.messages.map((message) => message.id),
      expected,
    );
    const emptyProjection = yield* projections
      .getRuntimeRecoveryProjection(empty)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(emptyProjection.messages, []);
    assert.equal(statements.length, 2);
    for (const [query, params] of statements) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(
        plan.some((row) => row.detail.includes("SEARCH message_run ")),
        JSON.stringify(plan),
      );
      assert.isTrue(
        plan.some((row) => row.detail.includes("messages_run_idx")),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => /\bSCAN message\b/.test(row.detail)),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => row.detail.includes("messages_thread_created_idx")),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds runtime provider-thread reads by ownership and preserves recovery liveness", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("ownership");
    const other = yield* createThread("other-owner");
    const ownerNodeId = NodeId.make("node:recovery:owner");
    yield* projections.apply({
      id: EventId.make("event:recovery:owner"),
      type: "node.updated",
      threadId,
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: ownerNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    const cases = [
      { name: "direct", ownership: "direct", status: "active", ordinal: 2, included: true },
      { name: "owner", ownership: "owner", status: "active", ordinal: null, included: true },
      { name: "owner-only", ownership: "owner", status: "active", ordinal: 1, included: true },
      { name: "subagent", ownership: "subagent", status: "active", ordinal: 1, included: true },
      { name: "duplicate", ownership: "all", status: "active", ordinal: 1, included: true },
      { name: "roster", ownership: "direct", status: "idle", ordinal: 3, included: true },
      { name: "run", ownership: "owner", status: "idle", ordinal: 4, included: true },
      { name: "item", ownership: "subagent", status: "idle", ordinal: 5, included: true },
      { name: "waiting-run", ownership: "direct", status: "idle", ordinal: 6, included: true },
      { name: "settled", ownership: "all", status: "idle", ordinal: 7, included: false },
      { name: "unrelated", ownership: "none", status: "active", ordinal: 8, included: false },
      { name: "unrelated-run", ownership: "none", status: "idle", ordinal: 9, included: false },
    ] as const;
    for (const entry of cases) {
      const id = ProviderThreadId.make(`provider-thread:ownership:${entry.name}`);
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            entry.name === "owner-only"
              ? null
              : entry.ownership === "direct" || entry.ownership === "all"
                ? threadId
                : other,
          ownerNodeId:
            entry.ownership === "owner" || entry.ownership === "all" ? ownerNodeId : null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: entry.status,
          firstRunOrdinal: entry.ordinal,
          lastRunOrdinal: entry.ordinal,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          pendingBackgroundTasks:
            entry.name === "roster"
              ? [{ taskId: "shell", description: "background", kind: "command" }]
              : [],
        },
      });
      if (entry.ownership === "subagent" || entry.ownership === "all") {
        for (const suffix of ["a", "b"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, parent_node_id, provider, provider_thread_id,
               origin, status, updated_at, payload_json)
            VALUES (${`${id}:${suffix}`}, ${threadId}, ${ownerNodeId}, 'codex', ${id},
              'provider_native', 'completed', '', '{}')
          `;
        }
      }
      if (entry.name === "run" || entry.name === "unrelated-run") {
        yield* createRun(threadId, "waiting", { ordinal: entry.ordinal, providerThreadId: id });
      }
    }
    const waitingProviderThreadId = ProviderThreadId.make("provider-thread:ownership:waiting-run");
    const waitingRunId = yield* createRun(threadId, "completed", {
      ordinal: 6,
      providerThreadId: waitingProviderThreadId,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, ordinal, type,
         status, updated_at, payload_json)
      VALUES ('item:ownership', ${threadId}, ${waitingRunId}, ${ownerNodeId},
        ${ProviderThreadId.make("provider-thread:ownership:item")}, 1, 'assistant_message', 'waiting', '', '{}')
    `;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const nodeStatements: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT provider_thread.payload_json")) statements.push(compiled);
      if (compiled[0].includes("SELECT node.payload_json")) nodeStatements.push(compiled);
      return Effect.succeed(statement);
    };
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.equal(nodeStatements.length, 1);
    const nodePlan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${nodeStatements[0]![0]}`,
      nodeStatements[0]![1],
    );
    assert.isTrue(
      nodePlan.some((row) => /^SEARCH node USING INDEX .*nodes_live_idx/.test(row.detail)),
      JSON.stringify(nodePlan),
    );
    assert.deepEqual(
      projection.providerThreads.map((row) => row.id),
      cases
        .filter((entry) => entry.included)
        .toSorted((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.name.localeCompare(b.name))
        .map((entry) => ProviderThreadId.make(`provider-thread:ownership:${entry.name}`)),
    );
    assert.equal(statements.length, 1);
    const [query, params] = statements[0]!;
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
    assert.isFalse(
      plan.some((row) => /^SCAN provider_thread(?:$| )/.test(row.detail)),
      JSON.stringify(plan),
    );
    assert.isTrue(
      plan.some((row) => row.detail.includes("provider_threads_owner_idx")),
      JSON.stringify(plan),
    );
    assert.isFalse(
      plan.some((row) => /SEARCH (owner|n) USING INDEX .*nodes_thread/.test(row.detail)),
      JSON.stringify(plan),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["a wake cut before it started", { status: "starting", startedAt: null }],
] as const)("wakes the run whose subagent lost its shell, past %s", ([, later]) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("subagent-shell");
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:session`),
      type: "provider-session.attached",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const settledRun = yield* createRun(threadId, "completed", { providerThreadId });
    yield* createRun(threadId, later.status, {
      ordinal: 2,
      providerThreadId,
      completedAt: null,
      ...later,
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:roster`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "shell", description: "sleep 150", kind: "command", parentTaskId: "agent" },
        ],
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      { kind: "subagent", label: "sleep 150 (subagent agent)", id: "agent" },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("wakes a settled run whose native subagent ran on its own provider thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("native-subagent");
    const parentProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const childProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}:child`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    const subagentId = NodeId.make(`node:${threadId}:subagent`);
    // An older thread on the same Codex session is recovered first and stops it.
    const sibling = yield* createThread("a-shared-session");
    yield* createRun(sibling, "completed");
    for (const boundThreadId of [sibling, threadId]) {
      yield* projections.apply({
        id: EventId.make(`event:${boundThreadId}:session`),
        type: "provider-session.attached",
        threadId: boundThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const settledRun = yield* createRun(threadId, "completed", {
      providerThreadId: parentProviderThreadId,
    });
    for (const [id, nativeId] of [
      [parentProviderThreadId, "native-thread"],
      [childProviderThreadId, "agent-thread"],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            id === parentProviderThreadId ? threadId : ThreadId.make(`${threadId}:child`),
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: id === parentProviderThreadId ? 1 : null,
          lastRunOrdinal: id === parentProviderThreadId ? 1 : null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    const subagent = {
      threadId,
      runId: settledRun,
      origin: "provider_native",
      driver,
      providerInstanceId,
      childThreadId: null,
      prompt: "audit src",
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: NodeId.make(`node:${threadId}:root`),
        createdBy: "agent",
        providerThreadId: childProviderThreadId,
        nativeTaskRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        title: null,
        model: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent-item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: TurnItemId.make(`item:${threadId}:subagent`),
        nodeId: subagentId,
        providerThreadId: childProviderThreadId,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "subagent",
        title: "audit",
        subagentId,
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      {
        kind: "subagent",
        label: "audit (id agent-thread)",
        id: "resume:codex:agent-thread",
        runId: settledRun,
      },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("startup ends the provider turn of a native child root it cancels", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const parentThreadId = yield* createThread("native-child-root-turn-parent");
    const threadId = yield* createThread("native-child-root-turn");
    const rootNodeId = NodeId.make(`node:${threadId}:thread-root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerTurnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:root`),
      type: "node.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    // A native subagent's turn belongs to no run attempt.
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-turn`),
      type: "provider-turn.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const subagentId = NodeId.make(`node:${parentThreadId}:subagent`);
    yield* projections.apply({
      id: EventId.make(`event:${parentThreadId}:subagent`),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        id: subagentId,
        threadId: parentThreadId,
        runId: null,
        parentNodeId: NodeId.make(`node:${parentThreadId}:root`),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId,
        childThreadId: threadId,
        nativeTaskRef: null,
        title: null,
        model: null,
        prompt: "sleep 300",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });

    yield* recovery.reconcile("startup");

    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      {
        root: projection.nodes.find((node) => node.id === rootNodeId)?.status,
        providerTurn: projection.providerTurns.find((turn) => turn.id === providerTurnId)?.status,
      },
      { root: "cancelled", providerTurn: "cancelled" },
      "a root startup recovery cancelled left its provider turn running",
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect(
  "drain-held user and queued runs auto-start across shutdown and startup recovery while non-drain runs stay queueHeld",
  () => {
    const adapter = {
      instanceId: providerInstanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider process needed for recovery test"),
    } as ProviderAdapter.ProviderAdapter["Service"];
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerDrainRecovery = Layer.mergeAll(
      layerDatabase,
      ProviderReplayHarness.layerWithRegistry(
        { name: "drain-recovery" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    );
    return Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const heldStore = yield* UpdateDrainHeldStore.UpdateDrainHeldStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;

      const drainThreadId = ThreadId.make("thread:recovery:drain-held-user");
      const drainQueuedThreadId = ThreadId.make("thread:recovery:drain-held-queued");
      const crashThreadId = ThreadId.make("thread:recovery:crash-held-user");

      for (const [threadId, title] of [
        [drainThreadId, "drain-held-user"],
        [drainQueuedThreadId, "drain-held-queued"],
        [crashThreadId, "crash-held-user"],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:recovery"),
          title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      }

      // 1) Drain-held starting user run on drainThreadId.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`send:${drainThreadId}`),
        threadId: drainThreadId,
        messageId: MessageId.make(`msg:${drainThreadId}:1`),
        text: "Start after update",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const drainRunId = (yield* projections.getThreadProjection(drainThreadId)).runs[0]!.id;

      // 2) Active turn + drain-held queued run on drainQueuedThreadId.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`send:${drainQueuedThreadId}:active`),
        threadId: drainQueuedThreadId,
        messageId: MessageId.make(`msg:${drainQueuedThreadId}:active`),
        text: "Running before drain cut",
        attachments: [],
        dispatchMode: { type: "defer_start" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`send:${drainQueuedThreadId}:queued`),
        threadId: drainQueuedThreadId,
        messageId: MessageId.make(`msg:${drainQueuedThreadId}:queued`),
        text: "Queued during drain",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const queuedBefore = yield* projections.getThreadProjection(drainQueuedThreadId);
      const activeBeforeQueued = queuedBefore.runs.find((run) => run.status !== "queued")!;
      const drainQueuedRunId = queuedBefore.runs.find((run) => run.status === "queued")!.id;
      // Mark the earlier turn completed so only the drain-held queued run remains on startup.
      yield* projections.apply({
        id: EventId.make(`event:${drainQueuedThreadId}:complete-active`),
        type: "run.updated",
        threadId: drainQueuedThreadId,
        runId: activeBeforeQueued.id,
        occurredAt: now,
        payload: { ...activeBeforeQueued, status: "completed", startedAt: now, completedAt: now },
      });

      // 3) Non-drain crashed starting user run on crashThreadId.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`send:${crashThreadId}`),
        threadId: crashThreadId,
        messageId: MessageId.make(`msg:${crashThreadId}:1`),
        text: "Crashed before send",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });

      yield* heldStore.write([drainRunId, drainQueuedRunId]);
      yield* recovery.reconcile("shutdown");

      // Shutdown keeps drain-held runs unheld while non-drain runs move to queueHeld.
      const afterShutdownDrain = yield* projections.getThreadProjection(drainThreadId);
      const afterShutdownQueued = yield* projections.getThreadProjection(drainQueuedThreadId);
      const afterShutdownCrash = yield* projections.getThreadProjection(crashThreadId);
      assert.strictEqual(afterShutdownDrain.runs[0]?.status, "starting");
      assert.strictEqual(
        afterShutdownQueued.runs.find((run) => run.id === drainQueuedRunId)?.status,
        "queued",
      );
      assert.strictEqual(
        afterShutdownQueued.runs.find((run) => run.id === drainQueuedRunId)?.queueHeld,
        undefined,
      );
      assert.strictEqual(afterShutdownCrash.runs[0]?.status, "queued");
      assert.strictEqual(afterShutdownCrash.runs[0]?.queueHeld, true);

      // Startup auto-resends the drain-held starting run, resumes the drain-held queued run, and clears the marker.
      yield* recovery.reconcile("startup");
      const resumed = yield* orchestrator.resumeQueuedRuns;
      assert.strictEqual(resumed, 1);

      const afterStartupQueued = yield* projections.getThreadProjection(drainQueuedThreadId);
      assert.strictEqual(
        afterStartupQueued.runs.find((run) => run.id === drainQueuedRunId)?.status,
        "starting",
      );
      assert.strictEqual(
        afterStartupQueued.runs.find((run) => run.id === drainQueuedRunId)?.queueHeld,
        undefined,
      );

      const afterStartupCrash = yield* projections.getThreadProjection(crashThreadId);
      assert.strictEqual(afterStartupCrash.runs[0]?.status, "queued");
      assert.strictEqual(afterStartupCrash.runs[0]?.queueHeld, true);

      const effects = yield* sql<{
        readonly thread_id: string;
        readonly effect_type: string;
        readonly payload_json: string;
      }>`
        SELECT thread_id, effect_type, payload_json
        FROM orchestration_v2_effect_outbox
        WHERE thread_id IN (${drainThreadId}, ${drainQueuedThreadId}, ${crashThreadId})
          AND status = 'pending'
        ORDER BY thread_id
      `;
      const pendingByThread = new Map(
        effects.map((row) => [
          row.thread_id,
          { effectType: row.effect_type, runId: JSON.parse(row.payload_json).runId as string },
        ]),
      );
      assert.deepStrictEqual(pendingByThread.get(drainThreadId), {
        effectType: "provider-turn.start",
        runId: drainRunId,
      });
      assert.deepStrictEqual(pendingByThread.get(drainQueuedThreadId), {
        effectType: "provider-turn.start",
        runId: drainQueuedRunId,
      });
      assert.isUndefined(pendingByThread.get(crashThreadId));
      assert.strictEqual((yield* heldStore.read).size, 0);
    }).pipe(Effect.provide(layerDrainRecovery));
  },
);

it.effect(
  "shutdown recovery while drain gate is closed captures late messages for auto-start and keeps blocked archived/settled/snoozed runs held instead of cancelled",
  () => {
    const adapter = {
      instanceId: providerInstanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider process needed for recovery test"),
    } as ProviderAdapter.ProviderAdapter["Service"];
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerDrainRecovery = Layer.mergeAll(
      layerDatabase,
      ProviderReplayHarness.layerWithRegistry(
        { name: "drain-late-and-blocked" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    );
    return Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const drainGate = yield* UpdateDrainGate.UpdateDrainGate;
      const heldStore = yield* UpdateDrainHeldStore.UpdateDrainHeldStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;

      const lateUserThread = ThreadId.make("thread:recovery:late-user");
      const archivedThread = ThreadId.make("thread:recovery:drain-archived");
      const settledThread = ThreadId.make("thread:recovery:drain-settled");
      const snoozedThread = ThreadId.make("thread:recovery:drain-snoozed");

      for (const [threadId, title] of [
        [lateUserThread, "late-user"],
        [archivedThread, "drain-archived"],
        [settledThread, "drain-settled"],
        [snoozedThread, "drain-snoozed"],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:recovery"),
          title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      }

      // Close the drain gate (simulating preflight / launcher online DB copy) without any prior heldStore.write.
      yield* drainGate.beginDrain;

      for (const threadId of [lateUserThread, archivedThread, settledThread, snoozedThread]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`send:${threadId}`),
          threadId,
          messageId: MessageId.make(`msg:${threadId}:1`),
          text: "Sent during preflight or DB backup",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      }

      // Mark archived, settled, and snoozed states before restart.
      const archivedProj = yield* projections.getThreadProjection(archivedThread);
      yield* projections.apply({
        id: EventId.make("event:archive-drain-thread"),
        type: "thread.metadata-updated",
        threadId: archivedThread,
        occurredAt: now,
        payload: { ...archivedProj.thread, archivedAt: now, updatedAt: now },
      });
      const settledProj = yield* projections.getThreadProjection(settledThread);
      yield* projections.apply({
        id: EventId.make("event:settle-drain-thread"),
        type: "thread.metadata-updated",
        threadId: settledThread,
        occurredAt: now,
        payload: {
          ...settledProj.thread,
          settledAt: now,
          settledOverride: "settled",
          updatedAt: now,
        },
      });
      const snoozedProj = yield* projections.getThreadProjection(snoozedThread);
      yield* projections.apply({
        id: EventId.make("event:snooze-drain-thread"),
        type: "thread.metadata-updated",
        threadId: snoozedThread,
        occurredAt: now,
        payload: {
          ...snoozedProj.thread,
          snoozedUntil: DateTime.add(now, { hours: 2 }),
          updatedAt: now,
        },
      });

      const lateRunId = (yield* projections.getThreadProjection(lateUserThread)).runs[0]!.id;
      const archivedRunId = (yield* projections.getThreadProjection(archivedThread)).runs[0]!.id;

      // Shutdown recovery captures all unstarted runs because drainGate is closed.
      yield* recovery.reconcile("shutdown");
      const persisted = yield* heldStore.read;
      assert.isTrue(persisted.has(lateRunId));
      assert.isTrue(persisted.has(archivedRunId));

      // Simulate fresh server boot (gate open) and run startup recovery.
      yield* drainGate.endDrain;
      yield* recovery.reconcile("startup");

      // Late user message on active thread auto-starts.
      const effects = yield* sql<{
        readonly thread_id: string;
        readonly effect_type: string;
      }>`
        SELECT thread_id, effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${lateUserThread} AND status = 'pending'
      `;
      assert.deepStrictEqual(effects, [
        { thread_id: lateUserThread, effect_type: "provider-turn.start" },
      ]);

      // Blocked archived, settled, and snoozed runs come back held (`queueHeld: true`), never cancelled.
      for (const blockedThread of [archivedThread, settledThread, snoozedThread]) {
        const afterStartup = yield* projections.getThreadProjection(blockedThread);
        assert.strictEqual(afterStartup.runs[0]?.status, "queued");
        assert.strictEqual(afterStartup.runs[0]?.queueHeld, true);
      }
      assert.strictEqual((yield* heldStore.read).size, 0);
    }).pipe(Effect.provide(layerDrainRecovery));
  },
);

const adapter = {
  instanceId: providerInstanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test never reaches a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const lastThreadId = ThreadId.make("z-last");
const makeStartupWakeLayer = (
  sql: SqlClient.SqlClient,
  signals: {
    readonly activated: Deferred.Deferred<void>;
    readonly woken: Deferred.Deferred<void>;
  },
) => {
  const offered = Deferred.makeUnsafe<void>();
  let workerListening = false;
  return ProviderReplayHarness.layerWithRegistry(
    { name: "restart-stuck-start" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      runEffectWorker: false,
      databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Effect.map(ProviderContinuationRequests.ProviderContinuationRequests, (live) => ({
          offer: (request) =>
            live.offer(request).pipe(Effect.andThen(Deferred.succeed(offered, undefined))),
          take: Effect.suspend(() => {
            workerListening = true;
            return live.take;
          }),
        })),
      ).pipe(Layer.provide(ProviderContinuationRequests.layer)),
      // The last thread is recovered after the child's result reached the parent. A worker that
      // already takes requests wakes the parent now, so recovery goes on only once it has.
      wrapProjectionStore: (store) => ({
        ...store,
        getRuntimeRecoveryProjection: (threadId) =>
          (threadId === lastThreadId
            ? Deferred.await(offered).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    workerListening ? Deferred.await(signals.woken) : Effect.void,
                  ),
                ),
              )
            : Effect.void
          ).pipe(Effect.andThen(store.getRuntimeRecoveryProjection(threadId))),
      }),
    },
  ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(signals.activated))));
};

const startThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project"),
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "start",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "review",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.childThreadId!;
});

// What the lost process leaves: a finished parent, and a finished child whose helper still runs.
const seedLostProcess = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  yield* startThread(parentThreadId);
  const childThreadId = yield* delegate(parentThreadId);
  yield* startThread(lastThreadId);
  const finished = Effect.fnUntraced(function* (threadId: ThreadId) {
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const finish = { status: "completed", startedAt: now, completedAt: now } as const;
    const common = { threadId, runId: run.id, occurredAt: now };
    return [
      {
        ...common,
        id: EventId.make(`${threadId}:run`),
        type: "run.updated",
        payload: { ...run, ...finish },
      },
      {
        ...common,
        id: EventId.make(`${threadId}:turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`${threadId}:turn`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          ...finish,
        },
      },
    ] satisfies OrchestrationV2DomainEvent[];
  });
  const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
  const helper = NodeId.make("native-helper");
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      ...(yield* finished(parentThreadId)),
      ...(yield* finished(childThreadId)),
      // The child owes its result until this helper ends, and recovering the child ends it.
      {
        id: EventId.make("helper"),
        type: "subagent.updated",
        threadId: childThreadId,
        runId: child.id,
        nodeId: helper,
        occurredAt: now,
        payload: {
          id: helper,
          threadId: childThreadId,
          runId: child.id,
          parentNodeId: child.rootNodeId!,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Look something up",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      },
    ],
  });
});

it.effect("a delegated result found during startup recovery leaves the parent a start to run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("a-parent");
    yield* seedLostProcess(parentThreadId).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "restart-stuck-start" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runEffectWorker: false, databaseLayer: Layer.succeed(SqlClient.SqlClient, sql) },
        ),
      ),
    );

    const activated = yield* Deferred.make<void>();
    const woken = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === parentThreadId &&
            event.payload.delegatedCompletion !== undefined,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Deferred.succeed(woken, undefined)),
        Effect.forkScoped,
      );

      // Startup as the server runs it: recover, settle delegated tasks, then activate.
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
      yield* orchestrator.recoverDelegatedTasks;
      yield* Deferred.succeed(activated, undefined);
      yield* Deferred.await(woken);

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const wake = parent.runs.at(-1)!;
      assert.strictEqual(wake.status, "starting");
      const claimed = yield* outbox.claimNext({ workerId: "worker" });
      assert.deepEqual(
        Option.getOrUndefined(claimed)?.request,
        { type: "provider-turn.start", runId: wake.id },
        "the run says starting, so the effect worker must find its start",
      );
    }).pipe(Effect.provide(makeStartupWakeLayer(sql, { activated, woken })));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a parent resumes its cut turn before it gets a delegated result after a restart", () => {
  const activated = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("cut-parent");
    yield* startThread(parentThreadId);
    const childThreadId = yield* delegate(parentThreadId);
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const cut = parent.runs[0]!;
    const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const now = yield* DateTime.now;
    const providerSessionId = ProviderSessionId.make("cut-parent-session");
    const turn = (run: OrchestrationV2Run, status: "running" | "completed") => {
      const times = { status, startedAt: now, completedAt: status === "completed" ? now : null };
      const common = { threadId: run.threadId, runId: run.id, occurredAt: now };
      return [
        {
          ...common,
          id: EventId.make(`${run.threadId}:run`),
          type: "run.updated",
          payload: { ...run, ...times },
        },
        {
          ...common,
          id: EventId.make(`${run.threadId}:turn`),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`${run.threadId}:turn`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef: null,
            ordinal: 1,
            ...times,
          },
        },
      ] satisfies OrchestrationV2DomainEvent[];
    };
    // What the lost process leaves: a parent mid-turn, and a finished child it has not heard from.
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("cut-parent:session"),
          type: "provider-session.attached",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: providerSessionId,
            driver,
            providerInstanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        {
          id: EventId.make("cut-parent:provider-thread"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.providerThreads.find((thread) => thread.id === cut.providerThreadId)!,
            providerSessionId,
            status: "active",
            nativeThreadRef: { driver, nativeId: "native", strength: "strong" },
          },
        },
        ...turn(cut, "running"),
        ...turn(child, "completed"),
      ],
    });

    // Startup as the server runs it: recover, settle delegated tasks, then activate.
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
    yield* orchestrator.recoverDelegatedTasks;
    yield* Deferred.succeed(activated, undefined);
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce();
    yield* orchestrator.streamDomainEventsFrom(0).pipe(
      Stream.filter(
        (event) =>
          event.type === "message.updated" &&
          event.threadId === parentThreadId &&
          event.payload.delegatedCompletion !== undefined,
      ),
      Stream.take(1),
      Stream.runDrain,
    );

    const { runs } = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      runs.map((run) => [run.status, run.restartContinuationOfRunId]),
      [
        ["cancelled", undefined],
        ["starting", cut.id],
        ["queued", undefined],
      ],
      "the cut turn's continuation runs, with the result queued behind it",
    );
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "restart-resume-order" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false, continueThreadsAfterServerUpdate: true },
      ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activated)))),
    ),
  );
});
