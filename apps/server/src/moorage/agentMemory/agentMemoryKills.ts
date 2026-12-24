import type { AgentMemoryKill } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { makeSharedAgentEnds } from "./sharedAgentEnds.ts";

const CHECK_INTERVAL = "1 second";
/** An agent the kernel killed is gone well within this; one still here outlived its command. */
const AGENT_EXIT_GRACE_MS = 1_500;
/** A scope can vanish before its provider says how the agent exited. */
const EXIT_REPORT_MS = 5_000;
/** A launch that never made its scope. */
const UNSEEN_LIMIT_MS = 60_000;

type Whose = "agentEnded" | "agentExited" | "agentAlive";

interface Unit {
  readonly agent: string;
  readonly threadId: string | undefined;
  readonly serves: (() => ReadonlyArray<string>) | undefined;
  /** Beside the slice of the agents, whose counter then doesn't have its kills. */
  readonly isOuter: boolean;
  readonly startedAt: number;
  seen: boolean;
  /** The kernel's count of processes killed for memory in this scope. */
  kills: number;
  /** How often this scope's own limit was the one that was full. */
  ownLimitHits: number;
  /** Kills the agent is known to have outlived. */
  outlived: number;
  /** Kills that were reported, whoever they hit. */
  listed: number;
  killedAt: number | undefined;
  reached: AgentMemoryKill["reached"];
  /** The agent's own process has exited, and whether by a SIGKILL that T3 did not send. */
  ended: boolean;
  isSigkilled: boolean;
  isEndListed: boolean;
  /** When either was noticed. */
  leftAt: number;
  gone: boolean;
}

export interface MemoryKillRecord {
  readonly program: string;
  /** The cgroup whose limit was full. Undefined when the computer's memory was. */
  readonly fullGroup: string | undefined;
}

/** From the kernel's `oom-kill:` lines, oldest first. */
export function readKillRecord(log: string, unit: string): MemoryKillRecord | undefined {
  const line = log
    .split("\n")
    .findLast((text) => /task_memcg=([^,]*)/.exec(text)?.[1]?.split("/").includes(unit));
  if (line === undefined) return undefined;
  // A program can put a comma into its name.
  const program = /,task=(.*),pid=\d+,uid=\d+/.exec(line)?.[1];
  if (program === undefined) return undefined;
  return {
    // Node names its main thread, and the kernel goes by that.
    program: program.replace(/-MainThread$/, ""),
    fullGroup: /,oom_memcg=([^,]*)/.exec(line)?.[1],
  };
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
  /** What the system's log says about the last such kill in a scope, if it may be read. */
  readonly explain: (unit: string) => Effect.Effect<MemoryKillRecord | undefined>;
  /** The limit an agent has now, for a scope that is gone. */
  readonly oneLimit: () => number;
}) {
  const units = new Map<string, Unit>();
  const sharedEnds = makeSharedAgentEnds();
  const lock = yield* Semaphore.make(1);
  const kills = yield* PubSub.unbounded<AgentMemoryKill>();
  let accounted: number | undefined;
  let sharedLimitHits: number | undefined;
  let seenTotal: number | undefined;

  const pathOf = (all: string, name: string, { isOuter }: Unit) =>
    isOuter ? `${all}/${name}` : `${all}/${input.ownedSlice}/${name}`;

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
      const events = yield* input.read(pathOf(all, name, unit), "memory.events");
      const count = counter(events, "oom_kill");
      if (count === undefined) {
        if (unit.seen || unit.ended) {
          unit.gone = true;
          if (!unit.ended) unit.leftAt = now;
          if (!unit.isOuter) left.push(unit);
        } else if (now - unit.startedAt > UNSEEN_LIMIT_MS) {
          units.delete(name);
        }
        continue;
      }
      unit.seen = true;
      const ownLimitHits = counter(events, "oom") ?? unit.ownLimitHits;
      if (count > unit.kills) {
        if (!unit.isOuter) accounted += count - unit.kills;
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
      if (last !== undefined) {
        last.kills += total - accounted;
        last.killedAt = now;
      }
      accounted = total;
    }
    return all;
  });

  const publish = Effect.fnUntraced(function* (
    all: string,
    name: string,
    unit: Unit,
    whose: Whose,
  ) {
    const count = Math.max(1, unit.kills - unit.listed);
    unit.listed = unit.kills;
    if (whose === "agentEnded") {
      unit.isEndListed = true;
      yield* sharedEnds.add(unit.serves);
    } else unit.outlived = unit.kills;
    const record = yield* input.explain(name);
    let { reached } = unit;
    // The counters of an agent that is gone went with it.
    if (whose !== "agentAlive" && record !== undefined) {
      const { fullGroup } = record;
      const isOwn = fullGroup?.split("/").includes(name) === true;
      reached = isOwn ? "agent" : fullGroup === all ? "all-agents" : "computer";
    }
    const full = reached === "agent" ? pathOf(all, name, unit) : all;
    const max = yield* input.read(full, "memory.max");
    yield* PubSub.publish(kills, {
      unit: name,
      agent: unit.agent,
      threadId: unit.threadId,
      ...(unit.serves === undefined ? {} : { serves: unit.serves() }),
      count,
      total: unit.kills,
      reached,
      limitBytes:
        reached === "computer"
          ? undefined
          : (limit(max) ?? (reached === "agent" ? input.oneLimit() : undefined)),
      ...(record === undefined ? {} : { program: record.program }),
      ...(whose === "agentAlive" ? {} : { [whose]: true }),
    });
  });

  /** Whom the kills in a scope hit, once that can be told. */
  const verdict = (unit: Unit, now: number): Whose | undefined => {
    if (unit.ended) return unit.isSigkilled ? "agentEnded" : "agentExited";
    if (unit.gone) return now - unit.leftAt >= EXIT_REPORT_MS ? "agentExited" : undefined;
    return now - (unit.killedAt ?? now) >= AGENT_EXIT_GRACE_MS ? "agentAlive" : undefined;
  };

  const check = lock.withPermit(
    Effect.gen(function* () {
      const all = yield* input.allAgents;
      if (all === undefined) return;
      const needsLook = [...units.values()].some(
        ({ kills: found, listed, gone, seen, isOuter }) =>
          found > listed || (!gone && (!seen || isOuter)),
      );
      if (!needsLook && (yield* readTotal(all)) === seenTotal) return;
      yield* refresh();
      const now = yield* Clock.currentTimeMillis;
      for (const [name, unit] of units) {
        const whose = unit.kills > unit.listed ? verdict(unit, now) : undefined;
        if (whose !== undefined) yield* publish(all, name, unit, whose);
        if (unit.gone && unit.threadId === undefined && unit.kills <= unit.listed)
          units.delete(name);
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
      place: "own" | "outer" = "own",
      serves?: () => ReadonlyArray<string>,
    ) {
      sharedEnds.forget(serves);
      // Counts before the first agent can add to them; no slice yet means no kills yet.
      if (accounted === undefined) {
        yield* lock.withPermit(refresh());
        accounted ??= 0;
        sharedLimitHits ??= 0;
      }
      const now = yield* Clock.currentTimeMillis;
      const entry: Unit = {
        agent,
        threadId,
        serves,
        isOuter: place === "outer",
        startedAt: now,
        seen: false,
        kills: 0,
        ownLimitHits: 0,
        outlived: 0,
        listed: 0,
        killedAt: undefined,
        reached: "agent",
        ended: false,
        isSigkilled: false,
        isEndListed: false,
        leftAt: now,
        gone: false,
      };
      if (entry.isOuter) {
        // One that ran before this server has a past, which is not news.
        const all = yield* input.allAgents;
        const events =
          all === undefined ? "" : yield* input.read(pathOf(all, unit, entry), "memory.events");
        entry.kills = entry.outlived = entry.listed = counter(events, "oom_kill") ?? 0;
        entry.ownLimitHits = counter(events, "oom") ?? 0;
      }
      units.set(unit, entry);
    }),
    /** The agent's own process exited; what is still in its scope is about to be stopped. */
    ended: (name: string, isSigkilled: boolean) =>
      lock.withPermit(
        Effect.gen(function* () {
          const unit = units.get(name);
          if (unit === undefined || unit.ended) return;
          unit.ended = true;
          unit.isSigkilled = isSigkilled;
          unit.leftAt = yield* Clock.currentTimeMillis;
          const all = yield* refresh();
          // Now, as the server itself may be about to stop.
          if (all !== undefined && unit.kills > unit.listed) {
            yield* publish(all, name, unit, isSigkilled ? "agentEnded" : "agentExited");
          }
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
          if (!unit.ended) return "unsure" as const;
          // One that exited by itself lost only a command.
          return unit.isSigkilled ? ("yes" as const) : ("no" as const);
        }),
      ),
    /** Memory ended the agent itself, also where the kernel's counters don't show it. */
    agentEnded: (name: string, byComputer: boolean) =>
      lock.withPermit(
        Effect.gen(function* () {
          const unit = units.get(name);
          const all = yield* input.allAgents;
          if (unit === undefined || all === undefined || unit.isEndListed) return;
          if (byComputer) unit.reached = "computer";
          yield* publish(all, name, unit, "agentEnded");
        }),
      ),
    sharedAgentEnded: sharedEnds.has,
    /** How many kills in the scope are known to be the agent's commands. */
    outlived: (name: string) => units.get(name)?.outlived ?? 0,
    /** Its thread goes on without this scope. Kills that nobody reported yet are reported now. */
    forget: (name: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          const unit = units.get(name);
          if (unit === undefined) return;
          const all = yield* refresh();
          if (all !== undefined && unit.kills > unit.listed) {
            yield* publish(all, name, unit, unit.isSigkilled ? "agentEnded" : "agentExited");
          }
          units.delete(name);
        }),
      ),
  };
});
