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
    const openProgram = (pid: number) => {
      open.add(pid);
      return {
        name: "node",
        exitCode: () => exitCodes.get(pid),
        close: () => void open.delete(pid),
      };
    };
    const ledger = yield* WindowsMemoryKills.make({
      events: () => queue.splice(0),
      open: openProgram,
    });
    const reports: Array<string> = [];
    yield* ledger.kills.pipe(
      Stream.runForEach(({ unit, count, total, reached, program, agentEnded, agentExited }) =>
        Effect.sync(() => {
          const agent = agentEnded === true ? "ended" : agentExited === true ? "gone" : "goes on";
          reports.push(`${unit}: ${count} of ${total} ${program} at ${reached}, agent ${agent}`);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const told = () => reports.splice(0);
    const refuse = (unit: string, pid: number, reached: "agent" | "all-agents" = "agent") => {
      queue.push({ type: "refused", unit, pid, reached, limitBytes: 5, program: openProgram(pid) });
    };
    const exit = (unit: string, pid: number, exitCode: number) => {
      exitCodes.set(pid, exitCode);
      queue.push({ type: "exited", unit, pid });
    };
    const begin = (unit: string, pid: number) => {
      ledger.started(unit, "claude", unit);
      ledger.held(unit, pid);
    };
    begin("works", 100);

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
    expect(told()).toEqual(["works: 2 of 2 node at agent, agent goes on"]);
    expect(yield* ledger.agentEnded("works")).toBe(false);

    // Windows says nothing about its second refusal, only that it crashed. Ctrl+C is no crash.
    refuse("works", 5, "all-agents");
    refuse("works", 6);
    refuse("works", 7);
    yield* TestClock.adjust("20 seconds");
    expect(told()).toEqual([]);
    exit("works", 5, 134);
    exit("works", 6, 1);
    exit("works", 7, 0xc000_013a);
    yield* TestClock.adjust("2 seconds");
    expect(told()).toEqual(["works: 1 of 3 node at all-agents, agent goes on"]);
    refuse("works", 8);
    exit("works", 8, 0xc000_013a);
    yield* TestClock.adjust("2 seconds");
    expect(told()).toEqual([]);

    // The provider sees the agent's exit before the job reports it.
    begin("dies", 200);
    refuse("dies", 200);
    yield* TestClock.adjust("250 millis");
    exitCodes.set(200, 1);
    yield* ledger.ended("dies");
    expect(yield* ledger.agentEnded("dies")).toBe(true);
    yield* TestClock.adjust("1 second");
    expect(told()).toEqual(["dies: 1 of 1 node at agent, agent ended"]);
    ledger.forgetThread("dies");
    expect(yield* ledger.agentEnded("dies")).toBe(false);

    // Behind a .cmd, whose cmd.exe passes the crash on. Nobody waits for the provider to stop it.
    begin("shim", 300);
    refuse("shim", 301);
    exit("shim", 301, 0xc000_0409);
    exitCodes.set(300, 0xc000_0409);
    yield* TestClock.adjust("250 millis");
    expect(told()).toEqual(["shim: 1 of 1 node at agent, agent ended"]);

    // An agent that ends by itself right after a command of it did.
    begin("leaves", 400);
    refuse("leaves", 401);
    exit("leaves", 401, 1);
    exitCodes.set(400, 1);
    yield* TestClock.adjust("250 millis");
    expect(told()).toEqual(["leaves: 1 of 1 node at agent, agent gone"]);
    expect(yield* ledger.agentEnded("leaves")).toBe(false);

    // Several threads share it.
    ledger.started("shared", "codex", undefined, () => ["session"]);
    ledger.held("shared", 600);
    refuse("shared", 601);
    exit("shared", 601, 1);
    yield* TestClock.adjust("2 seconds");
    expect(told()).toEqual(["shared: 1 of 1 node at agent, agent goes on"]);
    expect(yield* ledger.sharedAgentEnded("session")).toBe(false);
    refuse("shared", 600);
    exit("shared", 600, 134);
    yield* ledger.ended("shared");
    expect(yield* ledger.sharedAgentEnded("session")).toBe(true);
    ledger.started("next", "codex", undefined, () => ["session"]);
    expect(yield* ledger.sharedAgentEnded("session")).toBe(false);
    yield* ledger.ended("next");
    yield* TestClock.adjust("1 second");
    expect(told()).toEqual(["shared: 1 of 2 node at agent, agent ended"]);

    begin("stopped", 500);
    refuse("stopped", 501);
    for (const unit of ["works", "shim", "leaves", "stopped"]) yield* ledger.ended(unit);
    expect(yield* ledger.agentEnded("stopped")).toBe(false);
    yield* TestClock.adjust("1 second");
    expect(told()).toEqual([]);
    expect(open).toEqual(new Set());
  }),
);
