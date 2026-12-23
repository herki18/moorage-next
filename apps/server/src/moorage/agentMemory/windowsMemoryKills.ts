import type { AgentMemoryKill, AgentMemoryRefusal } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type { WindowsJobEvent, WindowsProgram } from "../../process/windowsJob.ts";

const CHECK_INTERVAL = "250 millis";
/** An agent that a refusal ended is gone well within this; one still here outlived its command. */
const AGENT_EXIT_GRACE_MS = 1_500;
/** A program that fails this soon after a refusal failed because of it. */
const REFUSAL_EFFECT_MS = 5_000;
const EXIT_POLL_INTERVAL = "100 millis";
const EXIT_POLL_ATTEMPTS = 20;
// Exceptions and aborts, such as V8's, Rust's and .NET's when out of memory. Node's abort() is 134.
const isCrash = (exitCode: number) => exitCode >= 0x8000_0000 || exitCode === 134;

type Reached = "agent" | "all-agents";

interface Refusal {
  readonly at: number;
  readonly reached: Reached;
  readonly limitBytes: number | undefined;
  readonly program: WindowsProgram | undefined;
  told: boolean;
}

interface Unit {
  readonly agent: string;
  readonly threadId: string | undefined;
  /** Windows reports a process once, so each is kept until it exits. */
  readonly refused: Map<number, Refusal>;
  /** Ended by a refusal, and not told yet: the agent may be about to follow. */
  ended: Array<Refusal>;
  endedAt: number;
  total: number;
}

/**
 * Windows ends nothing at a memory limit. It refuses, and most programs then end themselves, which
 * is told as a stop for memory. One that copes is told as a refusal.
 */
export const make = Effect.fn("windowsMemoryKills.make")(function* (
  events: () => ReadonlyArray<WindowsJobEvent>,
) {
  const units = new Map<string, Unit>();
  /** Threads whose agent memory ended, until their next session. */
  const agentsEnded = new Set<string>();
  const kills = yield* PubSub.unbounded<AgentMemoryKill>();
  const refusals = yield* PubSub.unbounded<AgentMemoryRefusal>();

  const settle = (unit: Unit, pid: number, refusal: Refusal, now: number) => {
    unit.refused.delete(pid);
    const exitCode = refusal.program?.exitCode();
    refusal.program?.close();
    const isSoon = now - refusal.at < REFUSAL_EFFECT_MS;
    // Without a code it was gone before it could be looked at, so right after the refusal.
    const failed =
      exitCode === undefined ? isSoon : isCrash(exitCode) || (exitCode !== 0 && isSoon);
    if (!failed) return;
    unit.ended.push(refusal);
    unit.endedAt = now;
  };

  const read = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const event of events()) {
      const unit = units.get(event.unit);
      if (event.type === "refused") {
        if (unit === undefined) {
          event.program?.close();
          continue;
        }
        const { reached, limitBytes, program } = event;
        unit.refused.set(event.pid, { at: now, reached, limitBytes, program, told: false });
        continue;
      }
      const refusal = unit?.refused.get(event.pid);
      if (unit !== undefined && refusal !== undefined) settle(unit, event.pid, refusal, now);
    }
    return now;
  });

  const tellEnded = Effect.fnUntraced(function* (name: string, unit: Unit, agentEnded: boolean) {
    const ended = unit.ended;
    const last = ended.at(-1);
    if (last === undefined) return;
    unit.ended = [];
    unit.total += ended.length;
    const names = new Set(ended.map(({ program }) => program?.name));
    const [program] = names;
    yield* PubSub.publish(kills, {
      unit: name,
      agent: unit.agent,
      threadId: unit.threadId,
      count: ended.length,
      total: unit.total,
      reached: last.reached,
      limitBytes: last.limitBytes,
      ...(names.size === 1 && program !== undefined ? { program } : {}),
      ...(agentEnded ? { agentEnded } : {}),
    });
  });

  const check = Effect.gen(function* () {
    const now = yield* read();
    for (const [name, unit] of units) {
      if (now - unit.endedAt >= AGENT_EXIT_GRACE_MS) yield* tellEnded(name, unit, false);
      for (const [pid, refusal] of unit.refused) {
        if (refusal.told || now - refusal.at < REFUSAL_EFFECT_MS) continue;
        refusal.told = true;
        yield* PubSub.publish(refusals, {
          unit: name,
          agent: unit.agent,
          threadId: unit.threadId,
          pid,
          program: refusal.program?.name,
          reached: refusal.reached,
          limitBytes: refusal.limitBytes,
        });
      }
    }
  });

  yield* Effect.sleep(CHECK_INTERVAL).pipe(
    Effect.andThen(Effect.suspend(() => (units.size === 0 ? Effect.void : check))),
    Effect.forever,
    Effect.forkScoped,
  );

  return {
    kills: Stream.fromPubSub(kills),
    refusals: Stream.fromPubSub(refusals),
    started: (name: string, agent: string, threadId: string | undefined) => {
      if (units.has(name)) return;
      if (threadId !== undefined) agentsEnded.delete(threadId);
      units.set(name, {
        agent,
        threadId,
        refused: new Map(),
        ended: [],
        endedAt: 0,
        total: 0,
      });
    },
    /** The agent's own process exited; what is still in its job is about to be stopped. */
    ended: Effect.fnUntraced(function* (name: string) {
      const unit = units.get(name);
      if (unit === undefined) return;
      const now = yield* read();
      units.delete(name);
      for (const [pid, refusal] of unit.refused) {
        // The report of its exit can still be on its way.
        if (refusal.program?.exitCode() !== undefined) settle(unit, pid, refusal, now);
        else refusal.program?.close();
      }
      if (unit.ended.length === 0) return;
      if (unit.threadId !== undefined) agentsEnded.add(unit.threadId);
      yield* tellEnded(name, unit, true);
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
    forget: (name: string) => void units.delete(name),
    forgetThread: (threadId: string) => void agentsEnded.delete(threadId),
  };
});
