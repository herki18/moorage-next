#!/usr/bin/env node

// oxlint-disable effecttsgo/node-builtin-import -- optional --log-file redirects process stdout/stderr to an append stream for Windows Task Scheduler.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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
import {
  readBuildServiceSnapshot,
  sendBuildServiceControl,
} from "@t3tools/build-service-client/client";
import { readControlKey } from "@t3tools/build-service-client/control-key";
import { resolveRuntimePaths } from "@t3tools/build-service-client/paths";
import type { BuildServiceSnapshot, QueueMode } from "@t3tools/build-service-client/protocol";
import * as QueueStateStore from "./QueueStateStore.ts";
import { awaitExecutableUpdateRestart, makeExecutableReplacementDetector } from "./SelfRestart.ts";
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
  readonly logFile: Option.Option<string>;
  readonly maxConcurrent: Option.Option<number>;
  readonly keepFreeGb: Option.Option<number>;
  readonly estimateGb: Option.Option<number>;
  readonly rejoinSeconds: Option.Option<number>;
  readonly hangSeconds: Option.Option<number>;
  readonly maxLogBytes: Option.Option<number>;
}

const DEFAULT_MAX_SERVICE_LOG_BYTES = 4 * 1024 * 1024;

export const rotateLogFileIfOversized = (
  logFilePath: string,
  maxBytes: number = DEFAULT_MAX_SERVICE_LOG_BYTES,
): void => {
  try {
    const stat = NodeFS.statSync(logFilePath);
    if (stat.isFile() && stat.size > maxBytes) {
      const backupPath = `${logFilePath}.1`;
      try {
        NodeFS.rmSync(backupPath, { force: true });
      } catch {
        // Ignore if previous backup could not be removed before rotating.
      }
      try {
        NodeFS.renameSync(logFilePath, backupPath);
      } catch {
        // Fall back to truncating in place if the log file cannot be renamed.
        NodeFS.truncateSync(logFilePath, 0);
      }
    }
  } catch {
    // Log file does not exist yet or cannot be stat'd.
  }
};

const redirectOutputToLogFile = (logFilePath: string): void => {
  NodeFS.mkdirSync(NodePath.dirname(logFilePath), { recursive: true, mode: 0o700 });
  rotateLogFileIfOversized(logFilePath);
  const fd = NodeFS.openSync(logFilePath, "a", 0o600);
  const writeToLog = (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    cb?: (error?: Error | null) => void,
  ): boolean => {
    const callback = typeof encoding === "function" ? encoding : cb;
    try {
      const buf =
        typeof chunk === "string"
          ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
          : chunk;
      NodeFS.writeSync(fd, buf);
      callback?.(null);
    } catch (error) {
      callback?.(error instanceof Error ? error : new Error(String(error)));
    }
    return true;
  };
  process.stdout.write = writeToLog as typeof process.stdout.write;
  process.stderr.write = writeToLog as typeof process.stderr.write;
};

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
  const logFilePath = Option.getOrUndefined(options.logFile);
  if (logFilePath !== undefined && logFilePath.trim().length > 0) {
    yield* Effect.sync(() => redirectOutputToLogFile(logFilePath.trim()));
  }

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
    Layer.provide(QueueStateStore.layerFile({ statePath: paths.queueStatePath })),
    Layer.provide(SystemMemory.layerPlatform),
  );

  const isExecutableReplaced = yield* makeExecutableReplacementDetector();

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const queue = yield* BuildQueue.BuildQueue;
      const running = yield* startSocketServer(paths);
      yield* Console.log(`Build service ready: ${running.socketPath}`);
      yield* awaitExecutableUpdateRestart({ queue, isExecutableReplaced });
      yield* Console.log("Build service executable updated while idle; exiting to restart.");
    }),
  ).pipe(Effect.provide(serviceLayer));
});

interface QueueLocationOptions {
  readonly stateDir: Option.Option<string>;
  readonly socket: Option.Option<string>;
}

const formatQueueStatus = (snapshot: BuildServiceSnapshot): string => {
  let running = 0;
  let waiting = 0;
  for (const build of snapshot.builds) {
    if (build.state === "building") running += 1;
    else if (build.state === "waiting") waiting += 1;
  }
  const lines = [
    `mode: ${snapshot.mode}`,
    ...(snapshot.reason !== undefined ? [`reason: ${snapshot.reason}`] : []),
    `drainRemaining: ${snapshot.drainRemaining}`,
    `running: ${running}`,
    `waiting: ${waiting}`,
    ...(snapshot.modeSaved
      ? []
      : ["warning: this mode could not be saved and will be lost if the service restarts"]),
  ];
  return lines.join("\n");
};

const refuseIfAgentThread = Effect.fn("buildService.refuseIfAgentThread")(function* () {
  const threadId = yield* Config.option(Config.String("T3CODE_THREAD_ID")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(threadId) && threadId.value.trim().length > 0) {
    yield* Console.error("Refusing to change the build queue from inside an agent thread.");
    process.exitCode = 2;
    return true;
  }
  return false;
});

const runQueueStatus = Effect.fn("buildService.queueStatus")(function* (
  options: QueueLocationOptions,
) {
  const paths = yield* resolveRuntimePaths({
    stateDir: Option.getOrUndefined(options.stateDir),
    socketPath: Option.getOrUndefined(options.socket),
  });
  yield* readBuildServiceSnapshot(paths.socketPath).pipe(
    Effect.flatMap((snapshot) => Console.log(formatQueueStatus(snapshot))),
    Effect.catch((error) =>
      Console.error(error.message).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
  );
});

const runQueueControl = Effect.fn("buildService.queueControl")(function* (
  options: QueueLocationOptions,
  mode: QueueMode,
  reason?: Option.Option<string>,
) {
  if (yield* refuseIfAgentThread()) return;
  const paths = yield* resolveRuntimePaths({
    stateDir: Option.getOrUndefined(options.stateDir),
    socketPath: Option.getOrUndefined(options.socket),
  });
  yield* readControlKey(paths.controlKeyPath).pipe(
    Effect.flatMap((key) =>
      sendBuildServiceControl({
        socketPath: paths.socketPath,
        key,
        mode,
        reason: reason !== undefined ? Option.getOrUndefined(reason) : undefined,
      }),
    ),
    Effect.flatMap((snapshot) =>
      Console.log(formatQueueStatus(snapshot)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (!snapshot.modeSaved) process.exitCode = 1;
          }),
        ),
      ),
    ),
    Effect.catch((error) =>
      Console.error(error.message).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
  );
});

const locationFlags = {
  stateDir: Flag.String("state-dir").pipe(
    Flag.withDescription("Directory for build history, logs, and ownership lock."),
    Flag.optional,
  ),
  socket: Flag.String("socket").pipe(
    Flag.withDescription("Unix domain socket or Windows named pipe path for build requests."),
    Flag.optional,
  ),
};

const reasonFlag = Flag.String("reason").pipe(
  Flag.withDescription("Optional reason shown to waiting callers."),
  Flag.optional,
);

const queueStatusCommand = Command.make("status", locationFlags, (options) =>
  runQueueStatus(options),
).pipe(Command.withDescription("Show build queue mode, reason, drain progress, and build counts."));

const queueOnCommand = Command.make("on", locationFlags, (options) =>
  runQueueControl(options, "running"),
).pipe(Command.withDescription("Turn the build queue on."));

const queueOffCommand = Command.make("off", locationFlags, (options) =>
  runQueueControl(options, "off"),
).pipe(Command.withDescription("Turn the build queue off so builds run directly."));

const queuePauseCommand = Command.make(
  "pause",
  { ...locationFlags, reason: reasonFlag },
  (options) => runQueueControl(options, "paused", options.reason),
).pipe(Command.withDescription("Pause starting new builds while running builds finish."));

const queueDrainCommand = Command.make(
  "drain",
  { ...locationFlags, reason: reasonFlag },
  (options) => runQueueControl(options, "draining", options.reason),
).pipe(
  Command.withDescription(
    "Let running and waiting builds finish, hold new builds, then stay paused.",
  ),
);

const queueResumeCommand = Command.make("resume", locationFlags, (options) =>
  runQueueControl(options, "running"),
).pipe(Command.withDescription("Resume a paused or draining build queue."));

const queueCommand = Command.make("queue").pipe(
  Command.withDescription("Inspect or change the build queue mode."),
  Command.withSubcommands([
    queueStatusCommand,
    queueOnCommand,
    queueOffCommand,
    queuePauseCommand,
    queueDrainCommand,
    queueResumeCommand,
  ]),
);

const command = Command.make(
  "t3-build-service",
  {
    ...locationFlags,
    logFile: Flag.String("log-file").pipe(
      Flag.withDescription("Append service output to this file instead of stdout/stderr."),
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
  // runBuildService returns only to restart on a new executable; exit even if a stray handle is left,
  // or the service would linger closed and systemd would never restart it.
  (options) => runBuildService(options).pipe(Effect.andThen(Effect.sync(() => process.exit(0)))),
).pipe(
  Command.withDescription("Queue and coordinate heavy cargo and dotnet builds."),
  Command.withSubcommands([queueCommand]),
);

export const runBuildServiceCli = (
  args: ReadonlyArray<string> = process.argv.slice(2),
  version = "0.0.0",
): void => {
  Command.runWith(command, { version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
};

if (import.meta.main) {
  runBuildServiceCli();
}
