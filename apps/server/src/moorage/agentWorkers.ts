import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as Settings from "../serverSettings.ts";

/**
 * Test and build programs start one worker per processor thread unless one of these says otherwise,
 * and many agents test at once. A number in the command itself wins, except over Vitest's variable.
 */
const VARIABLES = [
  "VITEST_MAX_WORKERS",
  "DOTNET_PROCESSOR_COUNT",
  "RUST_TEST_THREADS",
  "NEXTEST_TEST_THREADS",
  "CARGO_BUILD_JOBS",
] as const;

const applied = new Set<string>();

/** Terminals the owner opens inherit the server's variables, but not these. */
export const isAgentWorkerVariable = (name: string): boolean => applied.has(name);

/** Undefined for no limit. */
export function agentWorkers(setting: number | null, threads: number): number | undefined {
  if (setting === 0) return undefined;
  return setting ?? Math.max(2, Math.floor(threads / 4));
}

/** Changes what every agent started after this inherits. Variables the owner set stay. */
export function applyAgentWorkers(env: NodeJS.ProcessEnv, workers: number | undefined): void {
  for (const name of VARIABLES) {
    if (env[name] !== undefined && !applied.has(name)) continue;
    if (workers === undefined) {
      delete env[name];
      applied.delete(name);
    } else {
      env[name] = String(workers);
      applied.add(name);
    }
  }
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const env = yield* HostProcess.Environment;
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
