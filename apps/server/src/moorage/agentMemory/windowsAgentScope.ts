import type { AgentMemorySetting } from "@t3tools/contracts/moorageMemory";
import { AGENT_PROJECT_ENV } from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import {
  offerWindowsLaunch,
  windowsLaunchEnvironment,
  withdrawWindowsLaunch,
} from "../../process/windowsLaunches.ts";
import { currentAgentWorkers } from "../agentWorkers.ts";
import { agentMemoryLimits, memoryToKeepFree } from "./agentMemoryLimits.ts";
import { openWindowsJobs, openWindowsProgram, type WindowsJobs } from "./windowsJobs.ts";
import * as WindowsMemoryKills from "./windowsMemoryKills.ts";

/** Windows ignores case in the names of variables. Of two spellings Node passes on the first. */
const byUpperCaseName = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env)
      .toSorted(([a], [b]) => (a < b ? 1 : -1))
      .map(([name, value]) => [name.toUpperCase(), value]),
  );

function setCurrentWindowsWorkers(hostEnvironment: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv) {
  const changes = currentAgentWorkers(byUpperCaseName(hostEnvironment), byUpperCaseName(env));
  for (const [variable, value] of changes) {
    for (const name of Object.keys(env)) if (name.toUpperCase() === variable) delete env[name];
    if (value !== undefined) env[variable] = value;
  }
}

// A job is created only once the agent runs, so a unit that is never held costs nothing.
export const make = Effect.fn("agentScope.makeWindows")(function* (
  hostEnvironment: NodeJS.ProcessEnv,
  unitName: (name: string, suffix: string) => string,
): Effect.fn.Return<AgentScopeShape, never, Scope.Scope> {
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  let setting: AgentMemorySetting | undefined;
  const currentLimits = () => {
    const { one, all } = agentMemoryLimits(totalMemoryBytes(), setting, "win32");
    return { one: one.max, all: all.max };
  };
  let opened: { readonly jobs: WindowsJobs | undefined } | undefined;
  const openJobs = Effect.suspend(() => {
    if (opened !== undefined) return Effect.succeed(opened.jobs);
    const limits = currentLimits();
    const jobs = openWindowsJobs(limits);
    opened = { jobs };
    return (
      jobs === undefined
        ? Effect.logWarning("Agents run without memory limits: Windows offers no jobs")
        : Effect.logInfo("Agents are held in Windows jobs", limits)
    ).pipe(Effect.as(jobs));
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => opened?.jobs?.close()));

  const memoryKills = yield* WindowsMemoryKills.make({
    events: () => opened?.jobs?.events() ?? [],
    open: openWindowsProgram,
    freeBytes: () => opened?.jobs?.freeBytes(),
    keepFreeBytes: () => memoryToKeepFree(totalMemoryBytes()),
    programs: () => opened?.jobs?.programs() ?? [],
    childOf: (unit, pid) => opened?.jobs?.childOf(unit, pid),
    end: (unit, pid) => opened?.jobs?.end(unit, pid) ?? false,
  });
  /** Agents by unit, from their launch until they stop. */
  const launched = new Map<
    string,
    {
      readonly agent: string;
      readonly threadId: string | undefined;
      readonly projectId: string | undefined;
      readonly serves: (() => ReadonlyArray<string>) | undefined;
    }
  >();

  return {
    ...AgentScope.defaultValue(),
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      survivesRestart,
      shared,
      serves,
    }) {
      const unit = unitName(name, "job");
      if (survivesRestart === true) return { command, args, unit };
      // There is no launch script here; providers start the agent with this very object.
      if (env !== undefined && env !== hostEnvironment) {
        setCurrentWindowsWorkers(hostEnvironment, env);
      }
      const owner = threadId === undefined || shared === true ? undefined : threadId;
      const projectId = env?.[AGENT_PROJECT_ENV];
      launched.set(unit, { agent: name, threadId: owner, projectId, serves });
      const jobs = yield* openJobs;
      if (jobs === undefined) return { command, args, unit };
      // Also for what else the server starts for this agent, until it stops.
      offerWindowsLaunch(unit, () => {
        const launch = jobs.prepare(unit);
        if (launch !== undefined) memoryKills.started(unit, name, owner, serves);
        return launch ?? { jobs: [], settled: () => {} };
      });
      return { command, args, unit, env: windowsLaunchEnvironment(unit) };
    }),
    hold: Effect.fn("agentScope.hold")(function* (unit, pid) {
      const jobs = yield* openJobs;
      const agent = launched.get(unit);
      if (jobs === undefined || agent === undefined) return;
      // Before the job reports anything about it.
      memoryKills.started(unit, agent.agent, agent.threadId, agent.serves);
      memoryKills.held(unit, pid);
      const held = jobs.hold(unit, pid, yield* Clock.currentTimeMillis);
      if (held === "not-in-all") {
        yield* Effect.logWarning("Could not put an agent's process in all its jobs", { unit, pid });
      } else if (held === "late") {
        // Its provider doesn't pass on what the launch adds to the environment.
        yield* Effect.logInfo("An agent's process joined its jobs only after its start", { unit });
      }
    }),
    windowsJobPids: (unit) => opened?.jobs?.pids(unit) ?? [],
    windowsPrograms: () =>
      memoryKills.commands().flatMap(({ unit, pid, reserved }) => {
        const agent = launched.get(unit);
        if (agent === undefined) return [];
        const { threadId, projectId } = agent;
        return [{ pid, agent: agent.agent, threadId, projectId, usedBytes: reserved }];
      }),
    stop: Effect.fn("AgentScope.stop")(function* (unit, options) {
      // Before any stopDelay: a program the agent does not outlive for long took it along.
      yield* memoryKills.ended(unit);
      withdrawWindowsLaunch(unit);
      if (options?.stopDelay !== undefined) yield* Effect.sleep(options.stopDelay);
      launched.delete(unit);
      opened?.jobs?.stop(unit);
    }),
    oomKilled: Effect.fn("agentScope.oomKilled")(function* (threadId, providerSessionId) {
      if (providerSessionId !== undefined) {
        if (yield* memoryKills.sharedAgentEnded(providerSessionId)) return true;
      }
      return yield* memoryKills.agentEnded(threadId);
    }),
    clear: (threadId) => Effect.sync(() => memoryKills.forgetThread(threadId)),
    memoryKills: memoryKills.kills,
    memory: {
      applyLimits: (next) =>
        Effect.sync(() => {
          setting = next;
          return opened?.jobs?.setLimits(currentLimits()) ?? true;
        }),
      use: Effect.gen(function* () {
        const jobs = yield* openJobs;
        if (jobs === undefined) return undefined;
        const { all, units } = jobs.memory();
        return {
          all: { ...all, swapBytes: undefined },
          notHeld: jobs.notHeld(),
          agents: units.flatMap(({ unit, ...memory }) => {
            const agent = launched.get(unit);
            if (agent === undefined) return [];
            const { threadId } = agent;
            return [{ ...memory, swapBytes: undefined, unit, agent: agent.agent, threadId }];
          }),
        };
      }),
    },
  };
});
