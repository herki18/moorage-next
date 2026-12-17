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

import * as BuildEstimateStore from "./BuildEstimateStore.ts";
import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import * as BuildQueue from "./BuildQueue.ts";
import { resolveRuntimePaths } from "./RuntimePaths.ts";
import { startSocketServer } from "./SocketServer.ts";
import * as SystemMemory from "./SystemMemory.ts";

const PositiveIntSchema = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
);
const NonNegativeNumberSchema = Schema.FiniteFromString.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveNumberSchema = Schema.FiniteFromString.check(Schema.isGreaterThan(0));

interface BuildServiceCliOptions {
  readonly stateDir: Option.Option<string>;
  readonly socket: Option.Option<string>;
  readonly maxConcurrent: Option.Option<number>;
  readonly keepFreeGb: Option.Option<number>;
  readonly estimateGb: Option.Option<number>;
  readonly rejoinSeconds: Option.Option<number>;
  readonly hangSeconds: Option.Option<number>;
  readonly maxLogBytes: Option.Option<number>;
}

const resolvePositiveIntConfig = Effect.fn("buildService.resolvePositiveIntConfig")(function* (
  flagValue: Option.Option<number>,
  envName: string,
  fallback: number,
) {
  if (Option.isSome(flagValue)) {
    return flagValue.value;
  }
  const raw = yield* Config.option(Config.Int(envName)).pipe(
    Effect.orElseSucceed(() => Option.none<number>()),
  );
  if (Option.isSome(raw) && raw.value >= 1) {
    return raw.value;
  }
  return fallback;
});

const resolveNumberConfig = Effect.fn("buildService.resolveNumberConfig")(function* (
  flagValue: Option.Option<number>,
  envName: string,
  fallback: number,
  allowZero: boolean,
) {
  if (Option.isSome(flagValue)) {
    return flagValue.value;
  }
  const raw = yield* Config.option(Config.String(envName)).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(raw)) {
    const parsed = Schema.decodeOption(allowZero ? NonNegativeNumberSchema : PositiveNumberSchema)(
      raw.value.trim(),
    );
    if (Option.isSome(parsed)) {
      return parsed.value;
    }
  }
  return fallback;
});

const runBuildService = Effect.fn("buildService.run")(function* (options: BuildServiceCliOptions) {
  const paths = yield* resolveRuntimePaths({
    stateDir: Option.getOrUndefined(options.stateDir),
    socketPath: Option.getOrUndefined(options.socket),
  });

  const maxConcurrent = yield* resolvePositiveIntConfig(
    options.maxConcurrent,
    "MOORAGE_BUILD_MAX_CONCURRENT",
    BuildQueue.DEFAULT_MAX_CONCURRENT,
  );
  const keepFreeGb = yield* resolveNumberConfig(
    options.keepFreeGb,
    "MOORAGE_BUILD_KEEP_FREE_GB",
    BuildQueue.DEFAULT_KEEP_FREE_BYTES / BuildEstimateStore.BYTES_PER_GIB,
    true,
  );
  const estimateGb = yield* resolveNumberConfig(
    options.estimateGb,
    "MOORAGE_BUILD_ESTIMATE_GB",
    BuildEstimateStore.DEFAULT_ESTIMATE_BYTES / BuildEstimateStore.BYTES_PER_GIB,
    false,
  );
  const rejoinSeconds = yield* resolvePositiveIntConfig(
    options.rejoinSeconds,
    "MOORAGE_BUILD_REJOIN_SECONDS",
    Math.round(BuildQueue.DEFAULT_REJOIN_TIMEOUT_MS / 1000),
  );
  const hangSeconds = yield* resolvePositiveIntConfig(
    options.hangSeconds,
    "MOORAGE_BUILD_HANG_SECONDS",
    Math.round(BuildQueue.DEFAULT_HANG_TIMEOUT_MS / 1000),
  );
  const maxLogBytes = yield* resolvePositiveIntConfig(
    options.maxLogBytes,
    "MOORAGE_BUILD_MAX_LOG_BYTES",
    BuildLogStore.DEFAULT_MAX_LOG_BYTES,
  );
  const isolationLayer = BuildIsolation.layer({
    slice: BuildIsolation.ownedBuildSlice(paths.stateDir),
  });
  const serviceLayer = BuildQueue.layer({
    maxConcurrent,
    keepFreeBytes: Math.round(keepFreeGb * BuildEstimateStore.BYTES_PER_GIB),
    defaultEstimateBytes: Math.round(estimateGb * BuildEstimateStore.BYTES_PER_GIB),
    rejoinTimeoutMs: rejoinSeconds * 1000,
    hangTimeoutMs: hangSeconds * 1000,
  }).pipe(
    Layer.provideMerge(isolationLayer),
    Layer.provide(BuildLogStore.layerFile({ logsDir: paths.logsDir, maxLogBytes })),
    Layer.provide(BuildHistoryStore.layerFile({ historyPath: paths.historyPath })),
    Layer.provide(BuildEstimateStore.layerFile({ estimatesPath: paths.estimatesPath })),
    Layer.provide(SystemMemory.layerProc),
  );

  return yield* Effect.scoped(
    Effect.gen(function* () {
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
      Flag.withDescription("Maximum number of builds running concurrently (default: 2)."),
      Flag.optional,
    ),
    keepFreeGb: Flag.String("keep-free-gb").pipe(
      Flag.withSchema(NonNegativeNumberSchema),
      Flag.withDescription("Gigabytes of RAM to keep free for the system (default: 4)."),
      Flag.optional,
    ),
    estimateGb: Flag.String("estimate-gb").pipe(
      Flag.withSchema(PositiveNumberSchema),
      Flag.withDescription("First-run memory guess in gigabytes for unknown builds (default: 4)."),
      Flag.optional,
    ),
    rejoinSeconds: Flag.String("rejoin-seconds").pipe(
      Flag.withSchema(PositiveIntSchema),
      Flag.withDescription("Seconds an abandoned queued build waits for a caller to rejoin."),
      Flag.optional,
    ),
    hangSeconds: Flag.String("hang-seconds").pipe(
      Flag.withSchema(PositiveIntSchema),
      Flag.withDescription("Seconds of silence before a running build is stopped (default: 1200)."),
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
