import { expect, it } from "@effect/vitest";
import type { AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AgentMemoryKills from "./agentMemoryKills.ts";

const record = (full: string, unit: string, program: string) =>
  `oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=/,mems_allowed=0,oom_memcg=${full},task_memcg=/agents/own/${unit},task=${program},pid=7,uid=1000`;
/** The oldest first, as the system prints them. */
const log = [
  record("/agents/own/a", "a", "sh"),
  record("/agents/own/a", "a", "node-MainThread"),
  record("/agents", "dying", "claude"),
].join("\n");

it.effect("reports commands killed for memory, each with the limit that was full", () =>
  Effect.gen(function* () {
    const files = new Map<string, string>([["/agents/memory.max", "28\n"]]);
    const ledger = yield* AgentMemoryKills.make({
      read: (controlGroup, file) => Effect.sync(() => files.get(`${controlGroup}/${file}`) ?? ""),
      allAgents: Effect.succeed("/agents"),
      ownedSlice: "own",
      explain: (unit) => Effect.succeed(AgentMemoryKills.readKillRecord(log, unit)),
      oneLimit: () => 16,
    });
    const reports: Array<Omit<AgentMemoryKill, "unit" | "agent" | "total">> = [];
    yield* ledger.kills.pipe(
      Stream.runForEach(({ unit: _unit, agent: _agent, total: _total, ...report }) =>
        Effect.sync(() => reports.push(report)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const events = (unit: string, oom: number, kills: number) =>
      files.set(`/agents/own/${unit}/memory.events`, `oom ${oom}\noom_kill ${kills}\n`);
    const totals = (sharedHits: number, kills: number) => {
      files.set("/agents/memory.events.local", `oom ${sharedHits}\n`);
      files.set("/agents/own/memory.events", `oom ${kills}\noom_kill ${kills}\n`);
    };
    totals(0, 0);
    for (const unit of ["a", "b", "dying"]) {
      yield* ledger.started(unit, "claude", unit);
      events(unit, 0, 0);
      files.set(`/agents/own/${unit}/memory.max`, "16\n");
    }
    yield* TestClock.adjust("1 second");

    events("a", 1, 2);
    totals(0, 2);
    yield* TestClock.adjust("4 seconds");
    expect(reports.splice(0)).toEqual([
      { threadId: "a", count: 2, reached: "agent", limitBytes: 16, program: "node" },
    ]);
    // Its turn may still fail for another reason.
    expect(yield* ledger.agentKilled("a")).toBe("no");

    // The shared limit takes a command from two agents, and a third agent itself.
    events("a", 1, 3);
    events("b", 0, 1);
    events("dying", 0, 1);
    totals(1, 5);
    yield* TestClock.adjust("1 second");
    expect(yield* ledger.agentKilled("dying")).toBe("unsure");
    yield* ledger.ended("dying", true);
    yield* TestClock.adjust("4 seconds");
    expect(reports.splice(0)).toEqual([
      {
        threadId: "dying",
        count: 1,
        reached: "all-agents",
        limitBytes: 28,
        program: "claude",
        agentEnded: true,
      },
      { threadId: "a", count: 1, reached: "all-agents", limitBytes: 28, program: "node" },
      { threadId: "b", count: 1, reached: "all-agents", limitBytes: 28 },
    ]);
    expect(yield* ledger.agentKilled("dying")).toBe("yes");
    yield* ledger.agentEnded("dying", false);
    yield* TestClock.adjust("1 second");
    expect(reports).toEqual([]);

    // One exits by itself after a command of it was ended. Another is gone before anyone looked,
    // and the third is a service in the slice above, which outlives this server.
    yield* ledger.started("leaving", "claude", "leaving");
    yield* ledger.started("shared", "codex", undefined);
    events("leaving", 0, 0);
    events("shared", 0, 0);
    yield* TestClock.adjust("1 second");
    events("leaving", 1, 1);
    totals(1, 6);
    yield* ledger.ended("leaving", false);
    yield* TestClock.adjust("4 seconds");
    expect(yield* ledger.agentKilled("leaving")).toBe("no");
    files.delete("/agents/own/shared/memory.events");
    totals(1, 7);
    files.set("/agents/service/memory.events", "oom 1\noom_kill 2\n");
    files.set("/agents/service/memory.max", "16\n");
    yield* ledger.started("service", "opencode-service", undefined, "outer");
    files.set("/agents/service/memory.events", "oom 2\noom_kill 3\n");
    yield* TestClock.adjust("8 seconds");
    const mine = { count: 1, reached: "agent", limitBytes: 16 };
    expect(reports.splice(0)).toEqual([
      { ...mine, threadId: "leaving", agentExited: true },
      { ...mine, threadId: undefined },
      { ...mine, threadId: undefined, agentExited: true },
    ]);

    // Both slices were stopped and made again, so the kernel counts from zero.
    for (const unit of ["a", "b", "dying"]) files.delete(`/agents/own/${unit}/memory.events`);
    totals(0, 0);
    yield* ledger.started("later", "claude", "later");
    events("later", 0, 0);
    yield* TestClock.adjust("1 second");
    events("later", 0, 1);
    totals(1, 1);
    yield* TestClock.adjust("4 seconds");
    expect(reports.splice(0)).toEqual([
      { threadId: "later", count: 1, reached: "all-agents", limitBytes: 28 },
    ]);
  }),
);
