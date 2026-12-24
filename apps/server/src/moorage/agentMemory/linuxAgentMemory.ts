import type { AgentMemorySetting } from "@t3tools/contracts/moorageMemory";
import type {
  AgentControlGroups,
  AgentMemoryFigures,
  AgentMemoryUse,
} from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Semaphore from "effect/Semaphore";

import {
  agentMemoryLimits,
  DEFAULT_AGENT_MEMORY,
  memoryLimitProperties,
} from "./agentMemoryLimits.ts";

const FOLLOW_INTERVAL = "1 second";
/** How long a launch may take to make its scope, and a refused limit is tried again. */
const FOLLOW_MS = 60_000;
/** How long the first agents wait for the owner's setting before they start with the defaults. */
const SETTING_WAIT = "5 seconds";
/** What launched the scope is in its name, as in `t3code-claude-0123abcd.scope`. */
const SCOPE = /^t3code-(.+)-[0-9a-f]{8}\.scope$/;

const bytes = (text: string) => {
  const value = Number.parseInt(text, 10);
  return Number.isSafeInteger(value) ? value : undefined;
};

/**
 * What a group holds that can't be dropped, from its `memory.stat`. Files in /tmp or /dev/shm are
 * memory as well, and so is what the kernel keeps for its programs: all of it counts for its limit.
 */
export const heldBytes = (stat: string) => {
  const read = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
  return read("anon") + read("shmem") + read("kernel") - read("slab_reclaimable");
};

/** The memory limits of this server's agents: one slice for all of them, a scope for each. */
export const make = Effect.fn("linuxAgentMemory.make")(function* (input: {
  readonly allSlice: string;
  readonly ownedSlice: string;
  readonly totalBytes: () => number;
  /** False when systemd refused. */
  readonly setProperties: (
    unit: string,
    properties: ReadonlyArray<string>,
  ) => Effect.Effect<boolean>;
  /** Reads a file of a cgroup; "" when there is none. */
  readonly read: (controlGroup: string, file: string) => Effect.Effect<string>;
  readonly list: (controlGroup: string) => Effect.Effect<ReadonlyArray<string>>;
  /** The cgroup of the slice for all, once it exists. */
  readonly allAgents: Effect.Effect<string | undefined>;
}) {
  const follower = yield* FiberHandle.make();
  const lock = yield* Semaphore.make(1);
  let setting = DEFAULT_AGENT_MEMORY;
  /** Until then nothing that has a limit gets another one: terminals outlive a restart. */
  const known = yield* Deferred.make<void>();
  let hasWaited = false;
  // VMs and containers can resize RAM live, so this is worked out at each use.
  const wanted = () => agentMemoryLimits(input.totalBytes(), setting);
  let appliedToAll: number | undefined;
  /** Agents whose scope may still be to come, with the limit they were started with. */
  const launches = new Map<string, { readonly max: number; readonly at: number }>();

  /** A failed update is tried again by the next launch. */
  const applyToAll = Effect.gen(function* () {
    const { all } = wanted();
    if (all.max === appliedToAll) return true;
    if (!(yield* Deferred.isDone(known))) {
      const group = yield* input.allAgents;
      const max = group === undefined ? "" : yield* input.read(group, "memory.max");
      if (bytes(max) !== undefined) return true;
    }
    if (!(yield* input.setProperties(input.allSlice, memoryLimitProperties(all)))) return false;
    if (appliedToAll !== undefined) {
      yield* Effect.logInfo("The memory limit of all agents changed", {
        slice: input.allSlice,
        previous: appliedToAll,
        ...wanted(),
      });
    }
    appliedToAll = all.max;
    return true;
  });

  /** Gives each running agent the limit of now. False when systemd refused one. */
  const applyToRunning = Effect.gen(function* () {
    const all = yield* input.allAgents;
    if (all === undefined || !(yield* Deferred.isDone(known))) return true;
    const groups = yield* Effect.forEach([all, `${all}/${input.ownedSlice}`], (slice) =>
      input
        .list(slice)
        .pipe(
          Effect.map((names) =>
            names
              .filter((name) => SCOPE.test(name))
              .map((unit) => ({ unit, group: `${slice}/${unit}`, isOwned: slice !== all })),
          ),
        ),
    );
    const results = yield* Effect.forEach(
      groups.flat(),
      Effect.fnUntraced(function* ({ unit, group, isOwned }) {
        const readMax = input.read(group, "memory.max").pipe(Effect.map((text) => text.trim()));
        const max = yield* readMax;
        if (max === "") return true;
        launches.delete(unit);
        const { one } = wanted();
        // A terminal is the user's own, and has no limit of its own.
        if (Number(max) === one.max || (max === "max" && !isOwned)) return true;
        if (yield* input.setProperties(unit, memoryLimitProperties(one))) return true;
        // One that ended meanwhile doesn't need a limit.
        return (yield* readMax) === "";
      }),
      { concurrency: 4 },
    );
    return results.every(Boolean);
  });

  /** An agent on its way when the limit changed gets its scope with the old one. */
  const hasOldLaunches = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      for (const [unit, { at }] of launches) if (now - at > FOLLOW_MS) launches.delete(unit);
      const { max } = wanted().one;
      return [...launches.values()].some((launch) => launch.max !== max);
    }),
  );

  const applyEverywhere = lock.withPermit(
    applyToAll.pipe(Effect.zipWith(applyToRunning, (toAll, toRunning) => toAll && toRunning)),
  );

  /** Until every agent has the limit of now. A later change starts it over. */
  const follow = FiberHandle.run(
    follower,
    Effect.sleep(FOLLOW_INTERVAL).pipe(
      Effect.andThen(applyEverywhere),
      Effect.zipWith(hasOldLaunches, (isApplied, hasOld) => isApplied && !hasOld),
      Effect.repeat({ until: (isDone) => isDone }),
      Effect.timeoutOption(FOLLOW_MS),
    ),
  );

  const figures = Effect.fnUntraced(function* (group: string) {
    const [stat, swap, max] = yield* Effect.all([
      input.read(group, "memory.stat"),
      input.read(group, "memory.swap.current"),
      input.read(group, "memory.max"),
    ]);
    return {
      usedBytes: heldBytes(stat),
      swapBytes: bytes(swap) ?? 0,
      limitBytes: bytes(max),
    } satisfies AgentMemoryFigures;
  });

  /**
   * The service of OpenCode, which is beside the terminals because it outlives this server, but has
   * the limit of an agent.
   */
  const services = Effect.gen(function* () {
    const all = yield* input.allAgents;
    if (all === undefined) return [];
    const found = yield* Effect.forEach(yield* input.list(all), (unit) =>
      Effect.gen(function* () {
        const agent = SCOPE.exec(unit)?.[1];
        const path = `${all}/${unit}`;
        if (agent === undefined || bytes(yield* input.read(path, "memory.max")) === undefined) {
          return [];
        }
        return [{ unit, path, agent, threadId: undefined }];
      }),
    );
    return found.flat();
  });

  return {
    wanted,
    services,
    /** The limit for an agent about to start. */
    launching: Effect.fnUntraced(function* (unit: string) {
      if (!hasWaited) {
        yield* Deferred.await(known).pipe(Effect.timeoutOption(SETTING_WAIT));
        hasWaited = true;
      }
      if (wanted().all.max !== appliedToAll) {
        const isFirst = appliedToAll === undefined;
        // The computer's memory changed, or systemd refused before.
        if ((yield* lock.withPermit(applyToAll)) && !isFirst) yield* follow;
      }
      yield* hasOldLaunches;
      const at = yield* Clock.currentTimeMillis;
      const { one } = wanted();
      launches.set(unit, { max: one.max, at });
      return one;
    }),
    applyLimits: Effect.fn("linuxAgentMemory.applyLimits")(function* (next: AgentMemorySetting) {
      setting = next;
      yield* Deferred.succeed(known, undefined);
      const isApplied = yield* applyEverywhere;
      if ((yield* hasOldLaunches) || !isApplied) yield* follow;
      return isApplied;
    }),
    use: Effect.fnUntraced(function* (groups: AgentControlGroups | undefined) {
      if (groups === undefined) {
        return { all: { usedBytes: 0, swapBytes: 0, limitBytes: appliedToAll }, agents: [] };
      }
      const all = yield* figures(groups.slice);
      const agents = yield* Effect.forEach(
        [...groups.scopes, ...(yield* services)],
        ({ path, agent, threadId }) =>
          figures(path).pipe(
            Effect.map((found) => ({
              ...found,
              unit: path.slice(path.lastIndexOf("/") + 1),
              agent,
              threadId,
            })),
          ),
        { concurrency: 8 },
      );
      return { all, agents } satisfies AgentMemoryUse;
    }),
  };
});
