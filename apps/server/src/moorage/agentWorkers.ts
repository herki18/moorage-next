import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as Settings from "../serverSettings.ts";
import { agentFolderVariables } from "./storage/agentVariables.ts";

/**
 * Test and build programs start one worker per processor thread unless told otherwise, and many
 * agents test at once. Only variables that leave a project's own choice alone belong here: those of
 * Vitest, nextest and Cargo's jobs also raise a number the project set, which breaks tests that must
 * run one by one. Such projects can read the first one in their own configuration.
 */
const VARIABLES = ["MOORAGE_AGENT_WORKERS", "DOTNET_PROCESSOR_COUNT", "RUST_TEST_THREADS"] as const;

const applied = new Set<string>();
/** Every number set so far, to tell an old one of ours in a copy from one the owner chose. */
const everApplied = new Set<string>();
/** The variables of the server itself, once a number was applied to them. */
let serverEnvironment: NodeJS.ProcessEnv = {};

const DOTNET_TOOLS_TO_PATH = "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH";
let keepsDotnetOffPath = false;

/** Terminals the owner opens inherit the server's variables, but not these. */
export const isAgentOnlyVariable = (name: string): boolean =>
  applied.has(name) || (keepsDotnetOffPath && name === DOTNET_TOOLS_TO_PATH);

/**
 * On Windows, the first `dotnet` in a new DOTNET_CLI_HOME adds that folder to the owner's PATH for
 * good. Agents make one per worktree, and cmd finds no programs once PATH is too long.
 */
export function keepDotnetOffPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  keepsDotnetOffPath = platform === "win32" && env[DOTNET_TOOLS_TO_PATH] === undefined;
  if (keepsDotnetOffPath) env[DOTNET_TOOLS_TO_PATH] = "false";
}

/** Undefined for no limit. */
export function agentWorkers(setting: number | null, threads: number): number | undefined {
  if (setting === 0) return undefined;
  return setting ?? Math.max(2, Math.floor(threads / 4));
}

/** Changes what every agent started after this inherits. Variables the owner set stay. */
export function applyAgentWorkers(env: NodeJS.ProcessEnv, workers: number | undefined): void {
  serverEnvironment = env;
  for (const name of VARIABLES) {
    if (env[name] !== undefined && !applied.has(name)) continue;
    if (workers === undefined) {
      delete env[name];
      applied.delete(name);
    } else {
      env[name] = String(workers);
      applied.add(name);
      everApplied.add(String(workers));
    }
  }
}

/**
 * What an agent that starts now must see differently from `env`, which its provider may have copied
 * before the last change. Undefined values are to be removed.
 */
export function currentAgentWorkers(
  current: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<readonly [name: string, value: string | undefined]> {
  const workers = VARIABLES.flatMap((name) => {
    const wanted = applied.has(name) ? current[name] : undefined;
    const copied = env[name];
    const isOwners = copied !== undefined && !everApplied.has(copied);
    // One of the owner's for the whole computer was never touched.
    if (isOwners || copied === wanted || (wanted === undefined && current[name] !== undefined))
      return [];
    return [[name, wanted] as const];
  });
  return [...workers, ...agentFolderVariables(current, env)];
}

/** The same command, started with the numbers of now. Only for systems with `env`. */
export function withCurrentAgentWorkers<
  Launch extends { readonly command: string; readonly args: ReadonlyArray<string> },
>(launch: Launch, current: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv): Launch {
  const changes = currentAgentWorkers(current, env);
  if (changes.length === 0) return launch;
  const settings = [
    ...changes.flatMap(([name, value]) => (value === undefined ? ["-u", name] : [])),
    ...changes.flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`])),
  ];
  return {
    ...launch,
    command: "/usr/bin/env",
    args: [...settings, launch.command, ...launch.args],
  };
}

/**
 * For threads of one long-lived agent process, which can be given variables but can't lose the ones
 * it started with. Empty until the number changed, so a provider's own variable stays in charge.
 */
export function agentWorkersForSharedProcess(): Readonly<Record<string, string>> {
  if (everApplied.size === 0 || (everApplied.size === 1 && applied.size > 0)) return {};
  const env = serverEnvironment;
  const unlimited = String(NodeOS.availableParallelism());
  return Object.fromEntries(
    VARIABLES.filter((name) => applied.has(name) || env[name] === undefined).map((name) => [
      name,
      env[name] ?? unlimited,
    ]),
  );
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const env = yield* HostProcess.Environment;
    keepDotnetOffPath(env, yield* HostProcess.Platform);
    const apply = (setting: number | null) =>
      Effect.sync(() =>
        applyAgentWorkers(env, agentWorkers(setting, NodeOS.availableParallelism())),
      );
    const changes = yield* settings.subscribeChanges;
    yield* settings.getSettings.pipe(
      Effect.map(({ agentWorkers: setting }) => setting),
      Effect.orElseSucceed(() => null),
      Effect.flatMap(apply),
    );
    yield* changes.pipe(
      Stream.runForEach(({ agentWorkers: setting }) => apply(setting)),
      Effect.forkScoped,
    );
  }),
);
