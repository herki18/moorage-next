#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import * as BuildQueue from "./BuildQueue.ts";
import { resolveRuntimePaths } from "./RuntimePaths.ts";
import { startSocketServer } from "./SocketServer.ts";

const PositiveIntSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
);

export interface BuildServiceCliOptions {
  readonly stateDir: Option.Option<string>;
  readonly socket: Option.Option<string>;
  readonly maxConcurrent: Option.Option<number>;
  readonly rejoinSeconds: Option.Option<number>;
  readonly maxLogBytes: Option.Option<number>;
}

const resolvePositiveIntConfig = Effect.fn("buildService.resolvePositiveIntConfig")(function* (
  flagValue: Option.Option<number>,
  envNames: ReadonlyArray<string>,
  fallback: number,
) {
  if (Option.isSome(flagValue)) {
    return flagValue.value;
  }
  for (const name of envNames) {
    const raw = yield* Config.option(Config.Int(name)).pipe(
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    if (Option.isSome(raw) && raw.value >= 1) {
      return raw.value;
    }
  }
  return fallback;
});

export const runBuildService = Effect.fn("buildService.run")(function* (
  options: BuildServiceCliOptions,
) {
  const paths = yield* resolveRuntimePaths({
    stateDir: Option.getOrUndefined(options.stateDir),
    socketPath: Option.getOrUndefined(options.socket),
  });

  const maxConcurrent = yield* resolvePositiveIntConfig(
    options.maxConcurrent,
    ["MOORAGE_BUILD_MAX_CONCURRENT", "MOORAGE_BUILD_AT_ONCE"],
    BuildQueue.DEFAULT_MAX_CONCURRENT,
  );
  const rejoinSeconds = yield* resolvePositiveIntConfig(
    options.rejoinSeconds,
    ["MOORAGE_BUILD_REJOIN_SECONDS"],
    Math.round(BuildQueue.DEFAULT_REJOIN_TIMEOUT_MS / 1000),
  );
  const maxLogBytes = yield* resolvePositiveIntConfig(
    options.maxLogBytes,
    ["MOORAGE_BUILD_MAX_LOG_BYTES"],
    BuildLogStore.DEFAULT_MAX_LOG_BYTES,
  );

  const serviceLayer = BuildQueue.layer({
    maxConcurrent,
    rejoinTimeoutMs: rejoinSeconds * 1000,
    mode: "active",
  }).pipe(
    Layer.provideMerge(BuildIsolation.layerProcessGroup),
    Layer.provide(BuildLogStore.layerFile({ logsDir: paths.logsDir, maxLogBytes })),
    Layer.provide(BuildHistoryStore.layerFile({ historyPath: paths.historyPath })),
  );

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const isolation = yield* BuildIsolation.BuildIsolation;
      yield* isolation.cleanupLeftovers;
      const running = yield* startSocketServer(paths);
      yield* Console.log(`Build service ready: ${running.socketPath}`);
      return yield* Effect.never;
    }),
  ).pipe(Effect.provide(serviceLayer));
});

const command = Command.make(
  "t3-build-service",
  {
    stateDir: Flag.String("state-dir").pipe(
      Flag.withDescription("Directory for build history, logs, and ownership lock."),
      Flag.optional,
    ),
    socket: Flag.String("socket").pipe(
      Flag.withDescription("Unix domain socket path for build requests and snapshot reads."),
      Flag.optional,
    ),
    maxConcurrent: Flag.String("max-concurrent").pipe(
      Flag.withSchema(PositiveIntSchema),
      Flag.withDescription("Maximum number of builds running concurrently (default: 1)."),
      Flag.optional,
    ),
    rejoinSeconds: Flag.String("rejoin-seconds").pipe(
      Flag.withSchema(PositiveIntSchema),
      Flag.withDescription("Seconds an abandoned queued build waits for a caller to rejoin."),
      Flag.optional,
    ),
    maxLogBytes: Flag.String("max-log-bytes").pipe(
      Flag.withSchema(PositiveIntSchema),
      Flag.withDescription("Maximum bytes written to each build log file before truncating."),
      Flag.optional,
    ),
  },
  (options) => runBuildService(options),
).pipe(Command.withDescription("Queue and coordinate heavy cargo and dotnet builds."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
