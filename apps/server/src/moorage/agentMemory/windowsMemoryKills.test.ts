import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { WindowsJobEvent } from "../../process/windowsJob.ts";
import * as WindowsMemoryKills from "./windowsMemoryKills.ts";

const GiB = 1024 ** 3;
const plentyFree = {
  freeBytes: () => 9 * GiB,
  keepFreeBytes: () => 4 * GiB,
  programs: () => [],
  childOf: () => undefined,
  end: () => false,
};

it.effect("tells programs that a refusal ended from those that go on, and from the agent", () =>
  Effect.gen(function* () {
    const queue: Array<WindowsJobEvent> = [];
    const exitCodes = new Map<number, number>();
    const open = new Set<number>();
    const openProgram = (pid: number) => {
      open.add(pid);
      return {
        name: "node",
        isLauncher: false,
        exitCode: () => exitCodes.get(pid),
        isGone: () => exitCodes.has(pid),
        close: () => void open.delete(pid),
      };
    };
    const ledger = yield* WindowsMemoryKills.make({
      ...plentyFree,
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
      queue.push({
        type: "refused",
        unit,
        pid,
        reached,
        limitBytes: 5,
        program: openProgram(pid),
        largest: undefined,
      });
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

interface FakeProgram {
  readonly unit: string;
  readonly name: string;
  inUse: number;
  readonly parent?: number;
  readonly isLauncher?: boolean;
}

/** A computer of 20 GB with these programs and the owner's. */
const smallComputer = Effect.fnUntraced(function* (programs: Record<number, FakeProgram>) {
  const running = new Map(Object.entries(programs).map(([pid, one]) => [Number(pid), one]));
  const computer = { owners: 0, exitMs: 0, frees: true, isBroken: false };
  const ended: Array<number> = [];
  const exitAt = new Map<number, number>();
  const reports: Array<string> = [];
  const events: Array<WindowsJobEvent> = [];
  const clock = yield* Clock.Clock;
  const now = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  const hasExited = (pid: number) => (exitAt.get(pid) ?? Infinity) <= now();
  const ledger = yield* WindowsMemoryKills.make({
    events: () => {
      if (computer.isBroken) throw new Error("broken");
      for (const [pid, { unit, inUse }] of running) {
        if (!hasExited(pid)) continue;
        running.delete(pid);
        if (!computer.frees) computer.owners += inUse;
        events.push({ type: "exited", unit, pid });
      }
      return events.splice(0);
    },
    open: (pid) => ({
      name: programs[pid]?.name,
      isLauncher: programs[pid]?.isLauncher === true,
      exitCode: () => (exitAt.has(pid) ? 137 : undefined),
      isGone: () => hasExited(pid),
      close: () => {},
    }),
    freeBytes: () =>
      [...running.values()].reduce((free, { inUse }) => free - inUse, 20 * GiB - computer.owners),
    keepFreeBytes: () => 4 * GiB,
    programs: () =>
      [...running].map(([pid, { unit, inUse }]) => ({ unit, pid, inUse, reserved: 9 * GiB })),
    childOf: (_unit, parent) => [...running].find(([, one]) => one.parent === parent)?.[0],
    end: (_unit, pid) => {
      ended.push(pid);
      exitAt.set(pid, now() + computer.exitMs);
      return true;
    },
  });
  yield* ledger.kills.pipe(
    Stream.runForEach(({ unit, program, reached, agentEnded }) =>
      Effect.sync(() => {
        reports.push(`${unit}: ${agentEnded === true ? "agent" : program} at ${reached}`);
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { ledger, computer, running, ended, exitAt, events, reports };
});

it.effect("ends the command that uses the most, and the next only if that was not enough", () =>
  Effect.gen(function* () {
    const { ledger, computer, ended, reports } = yield* smallComputer({
      // An agent behind a .cmd and npx, whose label says nothing about its program.
      1: { unit: "a", name: "cmd", inUse: 0, isLauncher: true },
      2: { unit: "a", name: "node", inUse: 0, isLauncher: true, parent: 1 },
      3: { unit: "a", name: "node", inUse: 5 * GiB, parent: 2 },
      4: { unit: "a", name: "node", inUse: 2 * GiB, parent: 3 },
      5: { unit: "b", name: "tsrs", inUse: 4 * GiB },
      6: { unit: "b", name: "node", inUse: GiB / 2 },
    });
    computer.exitMs = 5_000;
    ledger.started("a", "acp", "a");
    ledger.held("a", 1);
    ledger.started("b", "codex", "b");
    computer.isBroken = true;
    yield* TestClock.adjust("5 seconds");
    computer.isBroken = false;
    yield* TestClock.adjust("5 seconds");
    expect(ended).toEqual([]);

    computer.owners = 6 * GiB;
    yield* TestClock.adjust("30 seconds");
    expect(ended).toEqual([5]);
    computer.owners = 12 * GiB;
    yield* TestClock.adjust("30 seconds");
    // Never the agent itself, though it uses the most.
    expect(ended).toEqual([5, 4]);
    expect(reports).toEqual(["b: tsrs at computer", "a: node at computer"]);
  }),
);

it.effect("spares the others unless they grow, once an end has freed nothing", () =>
  Effect.gen(function* () {
    const { ledger, computer, running, ended } = yield* smallComputer({
      1: { unit: "a", name: "one", inUse: 3 * GiB },
      2: { unit: "a", name: "two", inUse: 2 * GiB },
      3: { unit: "a", name: "three", inUse: 1.5 * GiB },
    });
    // The owner's programs take all that gets free.
    computer.frees = false;
    computer.owners = 11.5 * GiB;
    ledger.started("a", "claude", "a");
    yield* TestClock.adjust("5 minutes");
    expect(ended).toEqual([1]);
    // Together they fill the computer, though none of them grows by much.
    running.get(2)!.inUse += 0.4 * GiB;
    yield* TestClock.adjust("1 minute");
    expect(ended).toEqual([1]);
    running.get(3)!.inUse += 0.7 * GiB;
    yield* TestClock.adjust("4 minutes");
    expect(ended).toEqual([1, 3]);
  }),
);

it.effect("tells the end of an agent behind a launcher as the agent's", () =>
  Effect.gen(function* () {
    const { ledger, running, exitAt, events, reports } = yield* smallComputer({
      1: { unit: "a", name: "cmd", inUse: 0, isLauncher: true },
      // As npx.cmd does it, before the program meant.
      3: { unit: "a", name: "node", inUse: 0, parent: 1 },
    });
    ledger.started("a", "pi", "a");
    ledger.held("a", 1);
    yield* TestClock.adjust("1 second");
    exitAt.set(3, 0);
    yield* TestClock.adjust("1 second");
    running.set(2, { unit: "a", name: "node", inUse: 0, parent: 1 });
    yield* TestClock.adjust("1 second");
    events.push({
      type: "refused",
      unit: "a",
      pid: 2,
      reached: "agent",
      limitBytes: 5,
      program: undefined,
      largest: undefined,
    });
    exitAt.set(1, 0).set(2, 0);
    yield* TestClock.adjust("1 second");
    expect(yield* ledger.agentEnded("a")).toBe(true);
    expect(reports).toEqual(["a: agent at agent"]);
  }),
);
