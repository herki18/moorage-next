import * as NodeOS from "node:os";

import type { AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";

import { describeProcess, readCommandJobs } from "../agentMemory/windowsJobs.ts";
import { LARGE_BYTES } from "./looseCommands.ts";
import type { TurnSystem } from "./turnSystem.ts";

/** Each command has a job, which its file names. What the system refuses to tell is left out. */
export const windowsTurns = (programs: AgentScopeShape["windowsPrograms"]): TurnSystem => {
  const ask = <Value>(question: () => Value, otherwise: Value) =>
    Effect.sync(question).pipe(Effect.catchDefect(() => Effect.succeed(otherwise)));
  return {
    stateOf: ({ pid, started, group }) =>
      ask(() => {
        if (describeProcess(pid)?.name.toLowerCase() === "turn") return "there";
        const job = started === null || group === null ? undefined : readCommandJobs(group);
        return (job?.pids.length ?? 0) > 0 ? "there" : null;
      }, null),
    memoryOf: (group) => ask(() => readCommandJobs(group)?.usedBytes ?? 0, 0),
    freeMemory: Effect.sync(() => NodeOS.freemem()),
    // A job within that of its agent, whatever it asked for.
    isAmongAgents: ({ thread }) => thread !== null,
    looseReader: () => (running) =>
      ask(() => {
        const inLine = new Set(
          running.flatMap(({ pid, group }) => [
            pid,
            ...((group === null ? undefined : readCommandJobs(group))?.pids ?? []),
          ]),
        );
        return (programs?.() ?? []).flatMap(({ pid, agent, threadId, projectId, usedBytes }) => {
          if (usedBytes < LARGE_BYTES || inLine.has(pid)) return [];
          const found = describeProcess(pid);
          // The agent itself, behind a launcher the limits don't know.
          if (found === undefined || found.name.toLowerCase() === agent.toLowerCase()) return [];
          return [
            {
              pid,
              thread: threadId ?? null,
              projectId: projectId ?? null,
              // Windows tells neither its folder nor, to others, what it was started with.
              folder: null,
              program: found.name,
              command: found.name,
              started: found.started,
              used: usedBytes,
            },
          ];
        });
      }, []),
  };
};
