import type { AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type {
  WindowsJobEvent,
  WindowsProgram,
  WindowsProgramMemory,
} from "../../process/windowsJob.ts";
import { makeSharedAgentEnds } from "./sharedAgentEnds.ts";

const CHECK_INTERVAL = "250 millis";
/** An agent that a refusal ended is gone well within this; one still here outlived its command. */
const AGENT_EXIT_GRACE_MS = 1_500;
/** A program that fails this soon after a refusal failed because of it. */
const REFUSAL_EFFECT_MS = 5_000;
const EXIT_POLL_INTERVAL = "100 millis";
const EXIT_POLL_ATTEMPTS = 20;
const CTRL_C_EXIT = 0xc000_013a;
// Exceptions and aborts, such as V8's, Rust's and .NET's when out of memory. Node's abort() is 134.
const isCrash = (exitCode: number) =>
  (exitCode >= 0x8000_0000 && exitCode !== CTRL_C_EXIT) || exitCode === 134;

/** Ending a smaller one would not help: something else fills the computer. */
const LEAST_WORTH_ENDING = 1024 ** 3;
/** Windows needs a moment to take back what an ended program held. */
const ROOM_AGAIN_MS = 2_000;

type Reached = "agent" | "all-agents" | "computer";

interface Refusal {
  readonly pid: number;
  readonly at: number;
  readonly reached: Reached;
  readonly limitBytes: number | undefined;
  readonly program: WindowsProgram | undefined;
  readonly largest: { readonly name: string; readonly bytes: number } | undefined;
  logged: boolean;
}

interface EndedProgram extends Refusal {
  readonly exitCode: number | undefined;
}

interface Unit {
  readonly agent: string;
  readonly threadId: string | undefined;
  readonly serves: (() => ReadonlyArray<string>) | undefined;
  /** The agent's own process, or the launcher that waits for it. */
  root: { readonly pid: number; readonly program: WindowsProgram | undefined } | undefined;
  /** Windows reports a process once, so each is kept until it exits. */
  readonly refused: Map<number, Refusal>;
  /** Ended by a refusal, and not told yet: the agent may be about to follow. */
  ended: Array<EndedProgram>;
  endedAt: number;
  total: number;
}

/**
 * Windows ends nothing at a memory limit. It refuses, and most programs then end themselves, which
 * is told as a stop for memory. One that copes is only logged. When the whole computer is about to
 * run out, the largest program an agent started is ended here.
 */
export const make = Effect.fn("windowsMemoryKills.make")(function* (input: {
  readonly events: () => ReadonlyArray<WindowsJobEvent>;
  readonly open: (pid: number) => WindowsProgram | undefined;
  readonly freeBytes: () => number | undefined;
  readonly keepFreeBytes: () => number;
  readonly programs: () => ReadonlyArray<WindowsProgramMemory>;
  readonly end: (unit: string, pid: number) => boolean;
}) {
  const units = new Map<string, Unit>();
  /** Threads whose agent memory ended, until their next session. */
  const agentsEnded = new Set<string>();
  const sharedEnds = makeSharedAgentEnds();
  const kills = yield* PubSub.unbounded<AgentMemoryKill>();
  let lastEndedAt = -Infinity;

  const settle = (unit: Unit, pid: number, refusal: Refusal, now: number) => {
    unit.refused.delete(pid);
    const exitCode = refusal.program?.exitCode();
    refusal.program?.close();
    const isSoon = now - refusal.at < REFUSAL_EFFECT_MS;
    // Without a code it was gone before it could be looked at, so right after the refusal.
    const failed =
      exitCode === undefined
        ? isSoon
        : isCrash(exitCode) || (exitCode !== 0 && exitCode !== CTRL_C_EXIT && isSoon);
    if (!failed) return;
    unit.ended.push({ ...refusal, exitCode });
    unit.endedAt = now;
  };

  const read = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const event of input.events()) {
      if (event.type === "not-held") {
        yield* Effect.logWarning("A program an agent started runs outside its limits", event);
        continue;
      }
      const unit = units.get(event.unit);
      if (event.type === "refused") {
        if (unit === undefined) {
          event.program?.close();
          continue;
        }
        const { reached, limitBytes, program, largest } = event;
        unit.refused.set(event.pid, {
          pid: event.pid,
          at: now,
          reached,
          limitBytes,
          program,
          largest,
          logged: false,
        });
        continue;
      }
      const refusal = unit?.refused.get(event.pid);
      if (unit !== undefined && refusal !== undefined) settle(unit, event.pid, refusal, now);
    }
    return now;
  });

  /**
   * The agent's own end: it was refused itself, or its launcher, such as cmd.exe for a `.cmd`,
   * passed on the crash of the program that was. Any other end only came after that of a command.
   */
  const agentAmong = ({ root, ended }: Unit) => {
    const exitCode = root?.program?.exitCode();
    return ended.find(
      (one) =>
        one.pid === root?.pid ||
        (exitCode !== undefined && isCrash(exitCode) && one.exitCode === exitCode),
    );
  };

  const tellEnded = Effect.fnUntraced(function* (name: string, unit: Unit, isGone: boolean) {
    const ended = unit.ended;
    const agentsOwn = isGone ? agentAmong(unit) : undefined;
    const main = agentsOwn ?? ended.at(-1);
    if (main === undefined) return;
    unit.ended = [];
    unit.total += ended.length;
    if (agentsOwn !== undefined && unit.threadId !== undefined) agentsEnded.add(unit.threadId);
    if (agentsOwn !== undefined) yield* sharedEnds.add(unit.serves);
    const names = new Set(ended.map(({ program }) => program?.name));
    const failed = agentsOwn !== undefined || names.size === 1 ? main.program?.name : undefined;
    const [largest] = ended
      .flatMap((one) => one.largest ?? [])
      .toSorted((left, right) => right.bytes - left.bytes);
    const program = largest?.name ?? failed;
    yield* PubSub.publish(kills, {
      unit: name,
      agent: unit.agent,
      threadId: unit.threadId,
      ...(unit.serves === undefined ? {} : { serves: unit.serves() }),
      count: ended.length,
      total: unit.total,
      reached: main.reached,
      limitBytes: main.limitBytes,
      ...(program === undefined ? {} : { program }),
      ...(isGone ? { [agentsOwn === undefined ? "agentExited" : "agentEnded"]: true } : {}),
    });
  });

  const keepRoom = Effect.fnUntraced(function* (now: number) {
    if (now - lastEndedAt < ROOM_AGAIN_MS) return;
    const freeBytes = input.freeBytes();
    if (freeBytes === undefined || freeBytes >= input.keepFreeBytes()) return;
    const candidates = input
      .programs()
      .filter(({ bytes }) => bytes >= LEAST_WORTH_ENDING)
      .toSorted((left, right) => right.bytes - left.bytes);
    for (const { unit: name, pid, bytes } of candidates) {
      const unit = units.get(name);
      if (unit === undefined || pid === unit.root?.pid) continue;
      const program = input.open(pid);
      const programName = program?.name;
      // The agent itself behind its launcher.
      const isAgent = programName?.toLowerCase() === unit.agent.toLowerCase();
      if (program === undefined || isAgent || !input.end(name, pid)) {
        program?.close();
        continue;
      }
      lastEndedAt = now;
      unit.refused.get(pid)?.program?.close();
      unit.refused.set(pid, {
        pid,
        at: now,
        reached: "computer",
        limitBytes: undefined,
        program,
        largest: programName === undefined ? undefined : { name: programName, bytes },
        logged: true,
      });
      yield* Effect.logWarning("Ended an agent's largest program: the computer ran low on memory", {
        unit: name,
        threadId: unit.threadId,
        program: programName,
        bytes,
        freeBytes,
      });
      return;
    }
  });

  const check = Effect.gen(function* () {
    const now = yield* read();
    yield* keepRoom(now);
    for (const [name, unit] of units) {
      const isGone = unit.root?.program?.exitCode() !== undefined;
      if (isGone || now - unit.endedAt >= AGENT_EXIT_GRACE_MS) yield* tellEnded(name, unit, isGone);
      for (const refusal of unit.refused.values()) {
        if (refusal.logged || now - refusal.at < REFUSAL_EFFECT_MS) continue;
        refusal.logged = true;
        yield* Effect.logInfo("A program an agent started was refused memory and goes on", {
          unit: name,
          threadId: unit.threadId,
          program: refusal.program?.name,
          reached: refusal.reached,
          limitBytes: refusal.limitBytes,
        });
      }
    }
  });

  const closeAll = ({ root, refused }: Unit) => {
    root?.program?.close();
    for (const { program } of refused.values()) program?.close();
  };

  yield* Effect.sleep(CHECK_INTERVAL).pipe(
    Effect.andThen(Effect.suspend(() => (units.size === 0 ? Effect.void : check))),
    Effect.forever,
    Effect.forkScoped,
  );

  return {
    kills: Stream.fromPubSub(kills),
    started: (
      name: string,
      agent: string,
      threadId: string | undefined,
      serves?: () => ReadonlyArray<string>,
    ) => {
      if (units.has(name)) return;
      if (threadId !== undefined) agentsEnded.delete(threadId);
      sharedEnds.forget(serves);
      units.set(name, {
        agent,
        threadId,
        serves,
        root: undefined,
        refused: new Map(),
        ended: [],
        endedAt: 0,
        total: 0,
      });
    },
    /** The first process of a unit is its agent; what else the server starts for it comes later. */
    held: (name: string, pid: number) => {
      const unit = units.get(name);
      if (unit !== undefined) unit.root ??= { pid, program: input.open(pid) };
    },
    /** The agent's own process exited; what is still in its job is about to be stopped. */
    ended: Effect.fnUntraced(function* (name: string) {
      const unit = units.get(name);
      if (unit === undefined) return;
      const now = yield* read();
      units.delete(name);
      // The report of an exit can still be on its way.
      for (const [pid, refusal] of unit.refused) {
        if (refusal.program?.exitCode() !== undefined) settle(unit, pid, refusal, now);
      }
      yield* tellEnded(name, unit, true);
      closeAll(unit);
    }),
    /** Waits for an exit that is still on its way. */
    agentEnded: Effect.fnUntraced(function* (threadId: string) {
      for (let attempt = 0; attempt < EXIT_POLL_ATTEMPTS; attempt++) {
        if (agentsEnded.has(threadId)) return true;
        const now = yield* read();
        const isUnsure = [...units.values()].some(
          (unit) =>
            unit.threadId === threadId &&
            (unit.ended.length > 0 ||
              [...unit.refused.values()].some(({ at }) => now - at < REFUSAL_EFFECT_MS)),
        );
        if (!isUnsure) return false;
        yield* Effect.sleep(EXIT_POLL_INTERVAL);
      }
      return false;
    }),
    sharedAgentEnded: sharedEnds.has,
    forgetThread: (threadId: string) => void agentsEnded.delete(threadId),
  };
});
