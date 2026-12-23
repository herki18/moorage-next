import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { WindowsJobEvent } from "../../process/windowsJob.ts";
import * as WindowsMemoryKills from "./windowsMemoryKills.ts";

it.effect("tells programs that a refusal ended from those that go on, and from the agent", () =>
  Effect.gen(function* () {
    const queue: Array<WindowsJobEvent> = [];
    const exitCodes = new Map<number, number>();
    const open = new Set<number>();
    const ledger = yield* WindowsMemoryKills.make(() => queue.splice(0));
    const reports: Array<string> = [];
    yield* ledger.kills.pipe(
      Stream.runForEach(({ unit, count, total, reached, program, agentEnded }) =>
        Effect.sync(() =>
          reports.push(
            `${unit}: ${count} of ${total} ${program} at ${reached}${agentEnded === true ? ", agent" : ""}`,
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* ledger.refusals.pipe(
      Stream.runForEach(({ unit, program }) =>
        Effect.sync(() => reports.push(`${unit}: ${program} goes on`)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const told = () => reports.splice(0);
    const refuse = (unit: string, pid: number, reached: "agent" | "all-agents" = "agent") => {
      open.add(pid);
      const program = {
        name: "node",
        exitCode: () => exitCodes.get(pid),
        close: () => void open.delete(pid),
      };
      queue.push({ type: "refused", unit, pid, reached, limitBytes: 5, program });
    };
    const exit = (unit: string, pid: number, exitCode: number) => {
      exitCodes.set(pid, exitCode);
      queue.push({ type: "exited", unit, pid });
    };
    for (const unit of ["works", "dies", "stopped"]) ledger.started(unit, "claude", unit);

    refuse("works", 1);
    refuse("works", 2);
    refuse("works", 3);
    exit("works", 1, 1);
    exit("works", 2, 0xc000_0409);
    exit("works", 3, 0);
    exit("works", 4, 1);
    yield* TestClock.adjust("1 second");
    expect(told()).toEqual([]);
    yield* TestClock.adjust("1 second");
    expect(told()).toEqual(["works: 2 of 2 node at agent"]);
    expect(yield* ledger.agentEnded("works")).toBe(false);

    // Windows says nothing about its second refusal, only that it crashed.
    refuse("works", 5, "all-agents");
    refuse("works", 6);
    yield* TestClock.adjust("20 seconds");
    expect(told()).toEqual(["works: node goes on", "works: node goes on"]);
    exit("works", 5, 134);
    exit("works", 6, 1);
    yield* TestClock.adjust("2 seconds");
    expect(told()).toEqual(["works: 1 of 3 node at all-agents"]);

    // The provider sees the agent's exit before the job reports it.
    refuse("dies", 7);
    yield* TestClock.adjust("250 millis");
    exitCodes.set(7, 134);
    yield* ledger.ended("dies");
    expect(yield* ledger.agentEnded("dies")).toBe(true);
    yield* TestClock.adjust("1 second");
    expect(told()).toEqual(["dies: 1 of 1 node at agent, agent"]);
    ledger.forgetThread("dies");
    expect(yield* ledger.agentEnded("dies")).toBe(false);

    refuse("stopped", 8);
    yield* ledger.ended("stopped");
    expect(yield* ledger.agentEnded("stopped")).toBe(false);
    expect(open).toEqual(new Set());
  }),
);
