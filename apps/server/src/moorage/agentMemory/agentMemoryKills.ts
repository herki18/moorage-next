import type { AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const CHECK_INTERVAL = "1 second";
/** An agent the kernel killed is gone well within this; one still here outlived its command. */
const AGENT_EXIT_GRACE_MS = 1_500;
/** A launch that never made its scope. */
const UNSEEN_LIMIT_MS = 60_000;

interface Unit {
  readonly agent: string;
  readonly threadId: string | undefined;
  readonly startedAt: number;
  seen: boolean;
  /** The kernel's count of processes killed for memory in this scope. */
  kills: number;
  /** How often this scope's own limit was the one that was full. */
  ownLimitHits: number;
  /** Kills the agent is known to have outlived. */
  outlived: number;
  killedAt: number | undefined;
  reached: AgentMemoryKill["reached"];
  /** The agent's own process has exited. */
  ended: boolean;
  gone: boolean;
}

const counter = (text: string, key: string) => {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
};

const limit = (text: string) => {
  const bytes = Number.parseInt(text, 10);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
};

/**
 * Tells a command that was killed for memory from an agent that was. systemd can't: with
 * OOMPolicy=continue it records nothing, and the scope of an agent killed alone is removed with its
 * counters. The slice above it keeps counting, so what it has more than its scopes belongs to the
 * scope that just went.
 */
export const make = Effect.fn("agentMemoryKills.make")(function* (input: {
  /** Reads a file of a cgroup; "" when there is none. */
  readonly read: (controlGroup: string, file: string) => Effect.Effect<string>;
  /** The cgroup of all this server's agents and terminals, once it exists. */
  readonly allAgents: Effect.Effect<string | undefined>;
  /** The slice under it that holds only the agents. */
  readonly ownedSlice: string;
}) {
  const units = new Map<string, Unit>();
  const lock = yield* Semaphore.make(1);
  const kills = yield* PubSub.unbounded<AgentMemoryKill>();
  let accounted: number | undefined;
  let sharedLimitHits: number | undefined;
  let seenTotal: number | undefined;

  const readTotal = Effect.fnUntraced(function* (all: string) {
    return counter(yield* input.read(`${all}/${input.ownedSlice}`, "memory.events"), "oom_kill");
  });

  const readSharedLimitHits = (all: string) =>
    input
      .read(all, "memory.events.local")
      .pipe(Effect.map((text) => counter(text, "oom") ?? sharedLimitHits ?? 0));

  /** `accounted` starts at what an earlier server's agents left in the counter. */
  const refresh = Effect.fnUntraced(function* () {
    const all = yield* input.allAgents;
    if (all === undefined) return undefined;
    // Before the scopes: a kill in between must not look like one nobody accounts for.
    const total = (yield* readTotal(all)) ?? 0;
    // A slice that systemd made again counts from zero.
    if (seenTotal !== undefined && total < seenTotal) {
      accounted = 0;
      // The slice above may be new too, or a terminal kept it and its count.
      sharedLimitHits = Math.min(sharedLimitHits ?? 0, yield* readSharedLimitHits(all));
    }
    accounted ??= total;
    sharedLimitHits ??= yield* readSharedLimitHits(all);
    seenTotal = total;
    const now = yield* Clock.currentTimeMillis;
    const killed: Array<{ readonly unit: Unit; readonly ownLimit: boolean }> = [];
    const left: Array<Unit> = [];
    for (const [name, unit] of units) {
      if (unit.gone) continue;
      const events = yield* input.read(`${all}/${input.ownedSlice}/${name}`, "memory.events");
      const count = counter(events, "oom_kill");
      if (count === undefined) {
        if (unit.seen || unit.ended) {
          unit.gone = true;
          left.push(unit);
        } else if (now - unit.startedAt > UNSEEN_LIMIT_MS) {
          units.delete(name);
        }
        continue;
      }
      unit.seen = true;
      const ownLimitHits = counter(events, "oom") ?? unit.ownLimitHits;
      if (count > unit.kills) {
        accounted += count - unit.kills;
        unit.kills = count;
        unit.killedAt = now;
        killed.push({ unit, ownLimit: ownLimitHits > unit.ownLimitHits });
      }
      unit.ownLimitHits = ownLimitHits;
    }
    if (killed.length > 0) {
      // Read after the scopes, so it has the hit that any kill they show comes from.
      const hits = yield* readSharedLimitHits(all);
      const shared = hits > sharedLimitHits;
      sharedLimitHits = hits;
      for (const { unit, ownLimit } of killed) {
        unit.reached = ownLimit ? "agent" : shared ? "all-agents" : "computer";
      }
    }
    if (total > accounted) {
      const last = left[0];
      if (last !== undefined) last.kills += total - accounted;
      accounted = total;
    }
    return all;
  });

  const check = lock.withPermit(
    Effect.gen(function* () {
      const all = yield* input.allAgents;
      if (all === undefined) return;
      const waiting = [...units.values()].some((unit) => !unit.gone && unit.kills > unit.outlived);
      const unseen = [...units.values()].some((unit) => !unit.gone && !unit.seen);
      if (!waiting && !unseen && (yield* readTotal(all)) === seenTotal) return;
      yield* refresh();
      const now = yield* Clock.currentTimeMillis;
      for (const [name, unit] of units) {
        if (unit.gone && unit.threadId === undefined) units.delete(name);
        if (
          unit.gone ||
          unit.ended ||
          unit.kills <= unit.outlived ||
          now - (unit.killedAt ?? now) < AGENT_EXIT_GRACE_MS
        ) {
          continue;
        }
        const count = unit.kills - unit.outlived;
        const { reached } = unit;
        unit.outlived = unit.kills;
        const limitBytes =
          reached === "computer"
            ? undefined
            : limit(
                yield* input.read(
                  reached === "agent" ? `${all}/${input.ownedSlice}/${name}` : all,
                  "memory.max",
                ),
              );
        yield* PubSub.publish(kills, {
          unit: name,
          agent: unit.agent,
          threadId: unit.threadId,
          count,
          total: unit.kills,
          reached,
          limitBytes,
        });
      }
    }),
  );

  yield* Effect.sleep(CHECK_INTERVAL).pipe(
    Effect.andThen(Effect.suspend(() => (units.size === 0 ? Effect.void : check))),
    Effect.forever,
    Effect.forkScoped,
  );

  return {
    kills: Stream.fromPubSub(kills),
    check,
    started: Effect.fnUntraced(function* (
      unit: string,
      agent: string,
      threadId: string | undefined,
    ) {
      // Counts before the first agent can add to them; no slice yet means no kills yet.
      if (accounted === undefined) {
        yield* lock.withPermit(refresh());
        accounted ??= 0;
        sharedLimitHits ??= 0;
      }
      units.set(unit, {
        agent,
        threadId,
        startedAt: yield* Clock.currentTimeMillis,
        seen: false,
        kills: 0,
        ownLimitHits: 0,
        outlived: 0,
        killedAt: undefined,
        reached: "agent",
        ended: false,
        gone: false,
      });
    }),
    /** The agent's own process exited; what is still in its scope is about to be stopped. */
    ended: (name: string) =>
      lock.withPermit(
        Effect.suspend(() => {
          const unit = units.get(name);
          if (unit === undefined || unit.ended) return Effect.void;
          unit.ended = true;
          return Effect.asVoid(refresh());
        }),
      ),
    /** "unsure" while an agent that may have been the victim has not exited yet. */
    agentKilled: (name: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          const unit = units.get(name);
          if (unit === undefined) return "no" as const;
          yield* refresh();
          if (unit.kills <= unit.outlived) return "no" as const;
          return unit.ended || unit.gone ? ("yes" as const) : ("unsure" as const);
        }),
      ),
    /** How many kills in the scope are known to be the agent's commands. */
    outlived: (name: string) => units.get(name)?.outlived ?? 0,
    forget: (name: string) => Effect.sync(() => void units.delete(name)),
  };
});
