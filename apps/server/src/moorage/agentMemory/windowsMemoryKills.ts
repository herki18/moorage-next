import type { AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type { WindowsJobEvent, WindowsProgram, WindowsProgramMemory } from "./windowsJobs.ts";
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
/** One that takes longer to end won't free anything soon. */
const STUCK_MS = 30_000;
/** After an end that freed little: other programs on the computer hold the memory. */
const PAUSE_MS = 10 * 60_000;
const SAME_FAULT_MS = 60 * 60_000;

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
  readonly isAgents: boolean;
}

interface Unit {
  readonly agent: string;
  readonly threadId: string | undefined;
  readonly serves: (() => ReadonlyArray<string>) | undefined;
  /** The agent's own process, or the launchers that wait for it and then the agent's. */
  readonly own: Array<{ readonly pid: number; readonly program: WindowsProgram | undefined }>;
  /** Windows reports a process once, so each is kept until it exits. */
  readonly refused: Map<number, Refusal>;
  /** Ended by a refusal, and not told yet: the agent may be about to follow. */
  ended: Array<EndedProgram>;
  endedAt: number;
  total: number;
}

/**
 * Windows only refuses at a memory limit; most programs then end themselves, which is told as a
 * stop for memory. When the whole computer is about to run out, the program that uses the most is
 * ended here. What one has only reserved would free nothing.
 */
export const make = Effect.fn("windowsMemoryKills.make")(function* (input: {
  readonly events: () => ReadonlyArray<WindowsJobEvent>;
  readonly open: (pid: number) => WindowsProgram | undefined;
  readonly freeBytes: () => number | undefined;
  readonly keepFreeBytes: () => number;
  readonly programs: () => ReadonlyArray<WindowsProgramMemory>;
  readonly childOf: (unit: string, pid: number) => number | undefined;
  readonly end: (unit: string, pid: number) => boolean;
}) {
  const units = new Map<string, Unit>();
  /** Threads whose agent memory ended, until their next session. */
  const agentsEnded = new Set<string>();
  const sharedEnds = makeSharedAgentEnds();
  const kills = yield* PubSub.unbounded<AgentMemoryKill>();
  /** The last one ended here, until it is gone. */
  let ending:
    | {
        readonly program: WindowsProgram;
        readonly inUse: number;
        readonly freeBefore: number;
        readonly at: number;
      }
    | undefined;
  /** With what agents' programs used then: they are ended all the same once they grow. */
  let paused: { readonly until: number; level: ReturnType<typeof levelOf> } | undefined;
  let lastFault = { text: "", at: -Infinity };

  // Not the time of day, which can be set back.
  const elapsed = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));

  /** One fault must not end the checks, nor fill the log. */
  const survive = <A, E, R>(effect: Effect.Effect<A, E, R>, fallback: A) =>
    Effect.catchDefect(effect, (defect) =>
      Effect.gen(function* () {
        const now = yield* elapsed;
        const text = String(defect);
        if (text !== lastFault.text || now - lastFault.at >= SAME_FAULT_MS) {
          lastFault = { text, at: now };
          yield* Effect.logError("A check of agents' memory failed", { defect });
        }
        return fallback;
      }),
    );

  const settle = (unit: Unit, pid: number, refusal: Refusal, now: number) => {
    unit.refused.delete(pid);
    const exitCode = refusal.program?.exitCode();
    refusal.program?.close();
    const isSoon = now - refusal.at < REFUSAL_EFFECT_MS;
    // Without a code it was gone before it could be looked at, so right after the refusal.
    const failed =
      refusal.reached === "computer" ||
      (exitCode === undefined
        ? isSoon
        : isCrash(exitCode) || (exitCode !== 0 && exitCode !== CTRL_C_EXIT && isSoon));
    if (!failed) return;
    const isAgents = unit.own.some((one) => one.pid === pid);
    unit.ended.push({ ...refusal, exitCode, isAgents });
    unit.endedAt = now;
  };

  const read = Effect.fnUntraced(function* () {
    const now = yield* elapsed;
    const nothing: ReadonlyArray<WindowsJobEvent> = [];
    const events = yield* survive(
      Effect.sync(() => input.events()),
      nothing,
    );
    for (const event of events) {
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
   * passed on the crash of one that was gone before it could be looked at. Any other end only came after that of a command.
   */
  const agentAmong = ({ own, ended }: Unit) => {
    const exitCode = own[0]?.program?.exitCode();
    return ended.find(
      (one) =>
        one.isAgents || (exitCode !== undefined && isCrash(exitCode) && one.exitCode === exitCode),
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

  const hasEnded = ({ program }: Unit["own"][number]) => program?.exitCode() !== undefined;

  /** The agent's own programs: what the server started and, below shells and `npx`, the first. */
  const followLaunch = (name: string, { own }: Unit) => {
    for (;;) {
      // A launcher may run a short helper first. One that ended stays until another follows it.
      const at = own.findLastIndex((one, index) => index === 0 || !hasEnded(one));
      const launcher = own[at];
      if (launcher?.program?.isLauncher !== true) return;
      const pid = input.childOf(name, launcher.pid);
      const program = pid === undefined ? undefined : input.open(pid);
      if (pid === undefined || program === undefined) return;
      for (const ended of own.splice(at + 1)) ended.program?.close();
      own.push({ pid, program });
      if (program.exitCode() !== undefined) return;
    }
  };

  /** What agents started, without the agents themselves. */
  const commands = () =>
    input
      .programs()
      .filter(({ unit, pid }) => !units.get(unit)?.own.some((one) => one.pid === pid));

  const levelOf = (programs: ReadonlyArray<WindowsProgramMemory>) => ({
    total: programs.reduce((sum, { inUse }) => sum + inUse, 0),
    each: new Map(programs.map(({ pid, inUse }) => [pid, inUse])),
  });

  const keepRoom = Effect.fnUntraced(function* (now: number) {
    if (ending !== undefined && !ending.program.isGone() && now - ending.at < STUCK_MS) return;
    const freeBytes = input.freeBytes();
    if (freeBytes === undefined) return;
    const isLow = freeBytes < input.keepFreeBytes();
    if (ending !== undefined) {
      const { program, inUse, freeBefore } = ending;
      program.close();
      ending = undefined;
      if (isLow && freeBytes - freeBefore < inUse / 2) {
        paused = { until: now + PAUSE_MS, level: levelOf(commands()) };
        yield* Effect.logWarning(
          "Ending an agent's program freed little: no more of them for ten minutes, unless they grow",
          { freeBytes, freeBefore, programUsed: inUse },
        );
        return;
      }
    }
    if (!isLow) return;
    if (paused !== undefined && now >= paused.until) paused = undefined;
    const programs = commands();
    let before: ReadonlyMap<number, number> | undefined;
    if (paused !== undefined) {
      const level = levelOf(programs);
      // From the least they used since, or what others took meanwhile would hide their growth.
      if (level.total < paused.level.total) paused.level = level;
      if (level.total - paused.level.total < LEAST_WORTH_ENDING) return;
      before = paused.level.each;
    }
    const growth = ({ pid, inUse }: WindowsProgramMemory) => inUse - (before?.get(pid) ?? 0);
    const candidates = programs
      .filter((one) => one.inUse >= LEAST_WORTH_ENDING && growth(one) > 0)
      .toSorted((left, right) => growth(right) - growth(left));
    for (const { unit: name, pid, inUse } of candidates) {
      const unit = units.get(name);
      if (unit === undefined) continue;
      const program = input.open(pid);
      const programName = program?.name;
      // Behind a launcher that is not known here.
      const isAgent = programName?.toLowerCase() === unit.agent.toLowerCase();
      const watched = program === undefined || isAgent ? undefined : input.open(pid);
      if (program === undefined || watched === undefined || !input.end(name, pid)) {
        program?.close();
        watched?.close();
        continue;
      }
      ending = { program: watched, inUse, freeBefore: freeBytes, at: now };
      unit.refused.get(pid)?.program?.close();
      unit.refused.set(pid, {
        pid,
        at: now,
        reached: "computer",
        limitBytes: undefined,
        program,
        largest: programName === undefined ? undefined : { name: programName, bytes: inUse },
        logged: true,
      });
      yield* Effect.logWarning("Ended an agent's largest program: the computer ran low on memory", {
        unit: name,
        threadId: unit.threadId,
        program: programName,
        inUse,
        freeBytes,
      });
      return;
    }
  });

  const checkUnit = Effect.fnUntraced(function* (name: string, unit: Unit, now: number) {
    followLaunch(name, unit);
    const isGone = unit.own[0]?.program?.exitCode() !== undefined;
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
  });

  const check = Effect.gen(function* () {
    const now = yield* read();
    for (const [name, unit] of units) yield* survive(checkUnit(name, unit, now), undefined);
    yield* survive(keepRoom(now), undefined);
  });

  const closeAll = ({ own, refused }: Unit) => {
    for (const { program } of own) program?.close();
    for (const { program } of refused.values()) program?.close();
  };

  yield* Effect.sleep(CHECK_INTERVAL).pipe(
    Effect.andThen(Effect.suspend(() => (units.size === 0 ? Effect.void : check))),
    Effect.forever,
    Effect.forkScoped,
  );

  return {
    kills: Stream.fromPubSub(kills),
    commands,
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
        own: [],
        refused: new Map(),
        ended: [],
        endedAt: 0,
        total: 0,
      });
    },
    /** The first process of a unit is its agent; what else the server starts for it comes later. */
    held: (name: string, pid: number) => {
      const unit = units.get(name);
      if (unit?.own.length === 0) unit.own.push({ pid, program: input.open(pid) });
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
