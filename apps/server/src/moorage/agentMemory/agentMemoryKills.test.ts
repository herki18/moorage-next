import { expect, it } from "@effect/vitest";
import type { AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AgentMemoryKills from "./agentMemoryKills.ts";

it.effect("reports commands killed for memory, each with the limit that was full", () =>
  Effect.gen(function* () {
    const files = new Map<string, string>([["/agents/memory.max", "28\n"]]);
    const ledger = yield* AgentMemoryKills.make({
      read: (controlGroup, file) => Effect.sync(() => files.get(`${controlGroup}/${file}`) ?? ""),
      allAgents: Effect.succeed("/agents"),
      ownedSlice: "own",
    });
    const reports: Array<Pick<AgentMemoryKill, "threadId" | "count" | "reached" | "limitBytes">> =
      [];
    yield* ledger.kills.pipe(
      Stream.runForEach(({ threadId, count, reached, limitBytes }) =>
        Effect.sync(() => reports.push({ threadId, count, reached, limitBytes })),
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
      { threadId: "a", count: 2, reached: "agent", limitBytes: 16 },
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
    yield* ledger.ended("dying");
    yield* TestClock.adjust("4 seconds");
    expect(reports.splice(0)).toEqual([
      { threadId: "a", count: 1, reached: "all-agents", limitBytes: 28 },
      { threadId: "b", count: 1, reached: "all-agents", limitBytes: 28 },
    ]);
    expect(yield* ledger.agentKilled("dying")).toBe("yes");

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
