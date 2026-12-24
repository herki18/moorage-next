import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { type AgentMemoryKill, AgentScope } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AgentMemoryNotices from "./AgentMemoryNotices.ts";

const GiB = 1024 ** 3;

interface FakeThread {
  run: string;
  /** When its run ended, in seconds. */
  ended?: number;
  session: string;
  readonly driver?: string;
  readonly instance?: string;
}

/** The parts of a thread's records that the notices read. */
const recordsOf = (id: string, thread: FakeThread) => ({
  thread: { id, archivedAt: null, deletedAt: null, lineage: { relationshipToParent: null } },
  runs: [
    {
      id: `run-${id}`,
      status: thread.run,
      rootNodeId: null,
      providerInstanceId: "instance",
      providerThreadId: `provider-${id}`,
      completedAt: thread.ended === undefined ? null : DateTime.makeUnsafe(thread.ended * 1000),
    },
  ],
  providerThreads: [{ id: `provider-${id}`, providerSessionId: `session-${id}` }],
  providerSessions: [
    {
      id: `session-${id}`,
      driver: thread.driver ?? "codex",
      status: thread.session,
      providerInstanceId: thread.instance ?? "instance",
    },
  ],
});

const startNotices = Effect.fnUntraced(function* (threads: ReadonlyMap<string, FakeThread>) {
  const told: Array<{ readonly thread: string; readonly message: string }> = [];
  const messaged: Array<string> = [];
  const kills = yield* PubSub.unbounded<AgentMemoryKill>();
  yield* Layer.build(
    AgentMemoryNotices.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          IdAllocator.layer,
          Layer.succeed(AgentScope, {
            ...AgentScope.defaultValue(),
            memoryKills: Stream.fromPubSub(kills),
          }),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            dispatch: ({ threadId }: { threadId: string }) =>
              Effect.sync(() => void messaged.push(threadId)),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            listActiveThreads: () =>
              Effect.sync(() => [...threads.keys()].map((id) => ({ id: ThreadId.make(id) }))),
            getThreadRecords: (id: ThreadId) => Effect.sync(() => recordsOf(id, threads.get(id)!)),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(EventSink.EventSinkV2, {
            write: ({ events }: { events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
              Effect.sync(() => {
                for (const event of events) {
                  if (event.type !== "turn-item.updated") continue;
                  if (event.payload.type !== "system_notice") continue;
                  told.push({ thread: event.threadId, message: event.payload.message });
                }
              }),
          } as unknown as EventSink.EventSinkV2["Service"]),
        ),
      ),
    ),
  );
  yield* TestClock.adjust("1 millis");
  return { told, messaged, publish: (kill: AgentMemoryKill) => PubSub.publish(kills, kill) };
});

it.effect("tells the threads whose shared agent ran out of memory, and starts nothing", () => {
  const threads = new Map<string, FakeThread>([
    ["at-work", { run: "running", session: "running" }],
    ["just-failed", { run: "failed", ended: 98, session: "error" }],
    ["failed-before", { run: "failed", ended: 20, session: "error" }],
    ["other-failure", { run: "failed", ended: 99, session: "ready" }],
    ["finishes", { run: "running", session: "running" }],
    ["stopped", { run: "interrupted", ended: 99, session: "error" }],
    ["done", { run: "completed", ended: 99, session: "error" }],
    ["other-process", { run: "failed", ended: 99, session: "error" }],
    ["claude", { run: "failed", ended: 99, session: "error", driver: "claudeAgent" }],
  ]);
  return Effect.gen(function* () {
    yield* TestClock.setTime(100_000);
    expect(yield* Clock.currentTimeMillis).toBe(100_000);
    const kill: AgentMemoryKill = {
      unit: "t3code-codex-1.job",
      agent: "codex",
      threadId: undefined,
      count: 1,
      total: 1,
      reached: "agent",
      limitBytes: 2 * GiB,
      agentEnded: true,
      serves: [...threads.keys()]
        .filter((id) => id !== "other-process" && id !== "claude")
        .map((id) => `session-${id}`),
    };
    const { told, messaged, publish } = yield* startNotices(threads);
    yield* publish(kill);
    yield* TestClock.adjust("1 second");
    expect(told.map(({ thread }) => thread)).toEqual(["just-failed"]);
    expect(told[0]?.message).toContain("reached their memory limit of 2.0 GB");

    threads.set("at-work", { run: "failed", ended: 101, session: "error" });
    threads.set("finishes", { run: "completed", ended: 101, session: "error" });
    yield* TestClock.adjust("1 minute");
    expect(told.map(({ thread }) => thread)).toEqual(["just-failed", "at-work"]);

    // The agent of one thread says it in the failure of its turn, one that left by itself nowhere.
    yield* publish({ ...kill, agent: "claude", threadId: "claude" });
    yield* publish({ ...kill, agentEnded: false, agentExited: true });
    yield* TestClock.adjust("1 minute");
    expect(told).toHaveLength(2);
    expect(messaged).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer));
});

it.effect("tells only the threads of the process that lost a command", () =>
  Effect.gen(function* () {
    const atWork = { run: "running", session: "running" };
    const openCode = { ...atWork, driver: "opencode" };
    const { messaged, publish } = yield* startNotices(
      new Map<string, FakeThread>([
        ["codex", atWork],
        ["other-codex", atWork],
        ["opencode", { ...openCode, instance: "work" }],
        ["other-opencode", { ...openCode, instance: "home" }],
      ]),
    );
    const kill: AgentMemoryKill = {
      unit: "t3code-codex-1.scope",
      agent: "codex",
      threadId: undefined,
      count: 1,
      total: 1,
      reached: "agent",
      limitBytes: 2 * GiB,
    };
    yield* publish({ ...kill, serves: ["session-codex"] });
    yield* publish({
      ...kill,
      unit: "t3code-opencode-1.scope",
      agent: "opencode",
      serves: ["work"],
    });
    // One that serves no thread, such as for a status check.
    yield* publish({ ...kill, unit: "t3code-opencode-2.scope", agent: "opencode" });
    yield* TestClock.adjust("1 second");
    expect(messaged).toEqual(["codex", "opencode"]);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
