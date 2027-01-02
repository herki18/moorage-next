import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import {
  CGROUPS,
  groupMemory,
  type LooseProcess,
  type SeenCommands,
  readLoose,
  readText,
} from "./looseCommands.ts";
import type { LineEntry } from "./turnFiles.ts";

type Read<Value> = Effect.Effect<Value, never, FileSystem.FileSystem>;

/** What the files of `turn` can't tell about its commands, because only the system knows. */
export interface TurnSystem {
  /** Null once nothing of it runs any more. Only then is its place free. */
  readonly stateOf: (entry: LineEntry) => Read<"there" | "paused" | null>;
  /** What the memory group of a command holds, in bytes. */
  readonly memoryOf: (group: string) => Read<number>;
  /** Of the whole computer, in bytes. */
  readonly freeMemory: Read<number>;
  /** Whether what it uses is in the sum of all agents too. */
  readonly isAmongAgents: (entry: LineEntry) => boolean;
  /** Large commands without a turn. Each reader keeps what it found out about them. */
  readonly looseReader: () => (
    running: ReadonlyArray<LineEntry>,
  ) => Read<ReadonlyArray<LooseProcess>>;
}

export const linuxTurns = (input: {
  /** That of the user's own systemd, if this computer has one. */
  readonly systemGroup: string | undefined;
  readonly controlGroups: AgentScopeShape["controlGroups"];
}): TurnSystem => ({
  stateOf: Effect.fnUntraced(function* ({ pid, started, group }) {
    const state = /^\d+ \(turn\) (\S)/.exec(yield* readText(`/proc/${pid}/stat`))?.[1];
    if (state !== undefined) return state === "T" || state === "t" ? "paused" : "there";
    const events =
      started === null || group === null ? "" : yield* readText(`${CGROUPS}${group}/cgroup.events`);
    return /^populated 1$/m.test(events) ? "there" : null;
  }),
  memoryOf: groupMemory,
  freeMemory: readText("/proc/meminfo").pipe(
    Effect.map((text) => Number(/^MemAvailable:\s+(\d+)/m.exec(text)?.[1] ?? 0) * 1024),
  ),
  // One that names its memory leaves the agents' groups.
  isAmongAgents: ({ asks }) => asks === null,
  looseReader: () => {
    const seen: SeenCommands = new Map();
    return (running) =>
      input.systemGroup === undefined
        ? Effect.succeed([])
        : readLoose({
            root: `${input.systemGroup}/app.slice/app-t3code.slice`,
            inLine: new Set(running.flatMap(({ pid, group }) => (group === null ? [pid] : []))),
            owned: input.controlGroups,
            seen,
          });
  },
});
