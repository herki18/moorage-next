import type * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  FRAME_KIND,
  MAX_RESPONSE_FRAME_BYTES,
  makeMultiFrameReader,
} from "@t3tools/build-service-client/protocol";

import {
  BuildIsolation,
  BuildIsolationSpawnError,
  BuildIsolationUnavailableError,
  type BuildIsolationConfig,
  type BuildScopeMemory,
  type BuildSpawnInput,
  type IsolatedBuildHandle,
} from "./BuildIsolation.ts";

const DETACHED_PIPE_DRAIN_FALLBACK_MS = 1_000;
const RUNNER_HANDSHAKE_TIMEOUT = Duration.seconds(10);
const MEMORY_SAMPLE_TIMEOUT = Duration.seconds(2);
const TERMINATE_SAMPLE_TIMEOUT = Duration.millis(500);
const TERMINATE_EXIT_WAIT_TIMEOUT = Duration.seconds(5);
const EXITED_MESSAGE_GRACE_TIMEOUT = Duration.millis(500);

const RUNNER_FRAME_KINDS = new Set<number>([
  FRAME_KIND.STDOUT,
  FRAME_KIND.STDERR,
  FRAME_KIND.CONTROL_REPLY,
]);

const RunnerMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("started"),
    pid: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("spawn-error"),
    message: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("memory"),
    currentBytes: Schema.optionalKey(Schema.Number),
    peakBytes: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("exited"),
    exitCode: Schema.Int,
    peakBytes: Schema.optionalKey(Schema.Number),
  }),
]);
type RunnerMessage = typeof RunnerMessageSchema.Type;

const RunnerStartRequestSchema = Schema.Struct({
  type: Schema.Literal("start"),
  real: Schema.String,
  cwd: Schema.String,
  args: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
});

const decodeRunnerMessage = Schema.decodeUnknownOption(Schema.fromJsonString(RunnerMessageSchema));
const encodeRunnerStartRequest = Schema.encodeEffect(
  Schema.fromJsonString(RunnerStartRequestSchema),
);

const nonEmptyOption = (value: Option.Option<string>): string | undefined =>
  Option.match(value, {
    onNone: () => undefined,
    onSome: (raw) => {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    },
  });

const safeMemoryBytes = (raw: number | undefined): number | undefined =>
  raw !== undefined && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;

const resolveWindowsRunnerPath = Effect.fn("BuildIsolation.resolveWindowsRunnerPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  explicitRunnerPath: string | undefined,
) {
  if (explicitRunnerPath !== undefined) {
    const trimmed = explicitRunnerPath.trim();
    if (trimmed.length === 0) return undefined;
    const stat = yield* fs.stat(trimmed).pipe(Effect.option);
    return Option.isSome(stat) && stat.value.type === "File" ? trimmed : undefined;
  }

  const envRunner = nonEmptyOption(
    yield* Config.option(Config.String("MOORAGE_BUILD_RUNNER")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    ),
  );
  const execDir = path.dirname(process.execPath);
  const candidates: Array<string> = [];

  if (envRunner !== undefined) {
    candidates.push(envRunner);
  }
  // Installed runtime layout (<home>\runtime\builds\t3.exe + t3-build-shim.exe)
  candidates.push(path.join(execDir, "t3-build-shim.exe"));
  // Extracted release archive layout (<archive>\t3.exe + build-shim\t3-build-shim.exe)
  candidates.push(path.join(execDir, "build-shim", "t3-build-shim.exe"));

  if (typeof import.meta.dirname === "string") {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    candidates.push(
      path.join(repoRoot, "native", "build-shim", "target", "release", "t3-build-shim.exe"),
      path.join(repoRoot, "native", "build-shim", "target", "debug", "t3-build-shim.exe"),
    );
  }

  for (const candidate of candidates) {
    const stat = yield* fs.stat(candidate).pipe(Effect.option);
    if (Option.isSome(stat) && stat.value.type === "File") {
      return candidate;
    }
  }
  return undefined;
});

type StartedEvent =
  | { readonly ok: true; readonly pid: number }
  | { readonly ok: false; readonly message: string };

interface ExitedEvent {
  readonly exitCode: number;
  readonly peakBytes: number | undefined;
}

export const makeWindowsJobIsolation = Effect.fn("BuildIsolation.makeWindows")(function* (
  config: BuildIsolationConfig,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layerScope = yield* Scope.Scope;

  const runnerPath = yield* resolveWindowsRunnerPath(fs, path, config.runnerPath);
  if (runnerPath === undefined) {
    const reason =
      "Windows build-shim runner (t3-build-shim.exe) was not found; refusing to start without Job Object isolation.";
    yield* Effect.logError(reason, { slice: config.slice });
    return yield* new BuildIsolationUnavailableError({ reason });
  }

  const spawnBuild = Effect.fn("BuildIsolation.spawnWindowsJob")(function* (
    input: BuildSpawnInput,
  ): Effect.fn.Return<IsolatedBuildHandle, BuildIsolationSpawnError> {
    const buildScope = yield* Scope.fork(layerScope);

    const toSpawnError = (cause: unknown) =>
      new BuildIsolationSpawnError({
        buildId: input.buildId,
        real: input.real,
        cwd: input.cwd,
        cause,
      });

    const failAndClose = (cause: unknown) =>
      Scope.close(buildScope, Exit.void).pipe(
        Effect.ignore,
        Effect.andThen(Effect.fail(toSpawnError(cause))),
      );

    const startedDeferred = yield* Deferred.make<StartedEvent>();
    const exitedDeferred = yield* Deferred.make<Option.Option<ExitedEvent>>();
    const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();

    let observedPeakBytes: number | undefined;
    let stdinClosed = false;
    let framingError: string | undefined;
    let pendingSample: Deferred.Deferred<BuildScopeMemory | undefined> | undefined;

    const closeStdin = () => {
      if (stdinClosed) return;
      stdinClosed = true;
      Queue.endUnsafe(stdinQueue);
    };

    const writeControlLine = (line: string): boolean => {
      if (stdinClosed) return false;
      return Queue.offerUnsafe(stdinQueue, Buffer.from(`${line}\n`, "utf8"));
    };

    const recordPeak = (reading: BuildScopeMemory) => {
      if (reading.currentBytes !== undefined) {
        observedPeakBytes =
          observedPeakBytes === undefined
            ? reading.currentBytes
            : Math.max(observedPeakBytes, reading.currentBytes);
      }
      if (reading.peakBytes !== undefined) {
        observedPeakBytes =
          observedPeakBytes === undefined
            ? reading.peakBytes
            : Math.max(observedPeakBytes, reading.peakBytes);
      }
    };

    const resolvePendingSample = (reading: BuildScopeMemory | undefined) => {
      const current = pendingSample;
      if (current === undefined) return;
      pendingSample = undefined;
      Deferred.doneUnsafe(current, Exit.succeed(reading));
    };

    const handleControlMessage = (msg: RunnerMessage) => {
      switch (msg.type) {
        case "started": {
          Deferred.doneUnsafe(startedDeferred, Exit.succeed({ ok: true, pid: msg.pid }));
          return;
        }
        case "spawn-error": {
          Deferred.doneUnsafe(startedDeferred, Exit.succeed({ ok: false, message: msg.message }));
          return;
        }
        case "memory": {
          const currentBytes = safeMemoryBytes(msg.currentBytes);
          const peakBytes = safeMemoryBytes(msg.peakBytes);
          const reading =
            currentBytes !== undefined || peakBytes !== undefined
              ? ({ currentBytes, peakBytes } satisfies BuildScopeMemory)
              : undefined;
          if (reading !== undefined) {
            recordPeak(reading);
          }
          resolvePendingSample(reading);
          return;
        }
        case "exited": {
          const peakBytes = safeMemoryBytes(msg.peakBytes);
          if (peakBytes !== undefined) {
            recordPeak({ currentBytes: undefined, peakBytes });
          }
          Deferred.doneUnsafe(
            exitedDeferred,
            Exit.succeed(
              Option.some({
                exitCode: msg.exitCode,
                peakBytes,
              }),
            ),
          );
          resolvePendingSample(
            observedPeakBytes !== undefined
              ? { currentBytes: undefined, peakBytes: observedPeakBytes }
              : undefined,
          );
          return;
        }
      }
    };

    yield* Scope.addFinalizer(
      buildScope,
      Effect.sync(() => {
        closeStdin();
      }),
    );

    const command = ChildProcess.make(runnerPath, ["--moorage-job-runner"], {
      cwd: input.cwd,
      extendEnv: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const child = yield* spawner.spawn(command).pipe(
      Scope.provide(buildScope),
      Effect.mapError(toSpawnError),
      Effect.catchDefect((cause) => Effect.fail(toSpawnError(cause))),
      Effect.tapError(() => Scope.close(buildScope, Exit.void).pipe(Effect.ignore)),
    );

    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.run(child.stdin),
      Effect.ensuring(
        Effect.sync(() => {
          closeStdin();
        }),
      ),
      Effect.ignore,
      Effect.forkIn(buildScope),
    );

    const frameReader = makeMultiFrameReader({
      allowedKinds: RUNNER_FRAME_KINDS,
      maxBytes: MAX_RESPONSE_FRAME_BYTES,
    });

    const stdoutFiber = yield* Stream.runForEach(child.stdout, (chunk) =>
      Effect.gen(function* () {
        for (const event of frameReader.push(chunk)) {
          if (event._tag === "error") {
            const message = `Job runner framing error: ${event.error.message}`;
            framingError = message;
            yield* Effect.logError(message, { buildId: input.buildId, real: input.real });
            const alreadyStarted = Deferred.isDoneUnsafe(startedDeferred);
            Deferred.doneUnsafe(startedDeferred, Exit.succeed({ ok: false, message }));
            resolvePendingSample(
              observedPeakBytes !== undefined
                ? { currentBytes: undefined, peakBytes: observedPeakBytes }
                : undefined,
            );
            if (alreadyStarted) {
              input.onOutput("e", Buffer.from(`[builds] ${message}; stopping build.\n`, "utf8"));
            }
            writeControlLine('{"type":"terminate"}');
            closeStdin();
            yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
            return yield* Effect.fail("framing-error" as const);
          }
          if (event.frame.kind === FRAME_KIND.STDOUT) {
            input.onOutput("o", event.frame.payload);
          } else if (event.frame.kind === FRAME_KIND.STDERR) {
            input.onOutput("e", event.frame.payload);
          } else if (event.frame.kind === FRAME_KIND.CONTROL_REPLY) {
            const line = Buffer.from(event.frame.payload).toString("utf8").trim();
            if (line.length > 0) {
              const decoded = decodeRunnerMessage(line);
              if (Option.isSome(decoded)) {
                handleControlMessage(decoded.value);
              }
            }
          }
        }
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          Deferred.doneUnsafe(
            startedDeferred,
            Exit.succeed({
              ok: false,
              message: "Job runner closed stdout before starting build.",
            }),
          );
          Deferred.doneUnsafe(exitedDeferred, Exit.succeed(Option.none()));
          resolvePendingSample(
            observedPeakBytes !== undefined
              ? { currentBytes: undefined, peakBytes: observedPeakBytes }
              : undefined,
          );
        }),
      ),
      Effect.ignore,
      Effect.forkIn(buildScope),
    );

    const stderrFiber = yield* Stream.runDrain(child.stderr).pipe(
      Effect.ignore,
      Effect.forkIn(buildScope),
    );

    const startJson = yield* encodeRunnerStartRequest({
      type: "start",
      real: input.real,
      cwd: input.cwd,
      args: input.args,
      env: input.env,
    }).pipe(
      Effect.catch((cause) =>
        child
          .kill({ killSignal: "SIGKILL" })
          .pipe(Effect.ignore, Effect.andThen(failAndClose(cause))),
      ),
    );
    if (!writeControlLine(startJson)) {
      yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
      return yield* failAndClose(new Error("Runner stdin closed before sending start request."));
    }

    const started = yield* Deferred.await(startedDeferred).pipe(
      Effect.timeoutOption(RUNNER_HANDSHAKE_TIMEOUT),
    );
    if (Option.isNone(started)) {
      yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
      return yield* failAndClose(new Error("Timed out waiting for Windows job runner to start."));
    }
    if (!started.value.ok) {
      yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
      return yield* failAndClose(new Error(started.value.message));
    }

    const childPid = started.value.pid;

    const sampleLiveMemory = Effect.fnUntraced(function* (
      timeout: Duration.Duration,
    ): Effect.fn.Return<BuildScopeMemory | undefined> {
      if (stdinClosed) {
        return observedPeakBytes !== undefined
          ? { currentBytes: undefined, peakBytes: observedPeakBytes }
          : undefined;
      }
      let waiter = pendingSample;
      if (waiter === undefined) {
        waiter = yield* Deferred.make<BuildScopeMemory | undefined>();
        pendingSample = waiter;
        if (!writeControlLine('{"type":"sample"}')) {
          pendingSample = undefined;
          return observedPeakBytes !== undefined
            ? { currentBytes: undefined, peakBytes: observedPeakBytes }
            : undefined;
        }
      }
      const sampled = yield* Deferred.await(waiter).pipe(Effect.timeoutOption(timeout));
      if (Option.isSome(sampled) && sampled.value !== undefined) {
        return sampled.value;
      }
      return observedPeakBytes !== undefined
        ? { currentBytes: undefined, peakBytes: observedPeakBytes }
        : undefined;
    });

    const readMemory: Effect.Effect<BuildScopeMemory | undefined> = sampleLiveMemory(
      MEMORY_SAMPLE_TIMEOUT,
    ).pipe(Effect.withSpan("BuildIsolation.readMemory"));

    let terminating = false;
    const terminatedDeferred = yield* Deferred.make<void>();

    const terminate = Effect.uninterruptible(
      Effect.gen(function* () {
        if (terminating) {
          yield* Deferred.await(terminatedDeferred);
          return;
        }
        terminating = true;
        yield* Effect.gen(function* () {
          if (!stdinClosed) {
            yield* sampleLiveMemory(TERMINATE_SAMPLE_TIMEOUT);
            writeControlLine('{"type":"terminate"}');
          }
          const exitedGracefully = yield* child.exitStatus.pipe(
            Effect.as(true),
            Effect.timeoutOption(TERMINATE_EXIT_WAIT_TIMEOUT),
            Effect.orElseSucceed(() => Option.none<boolean>()),
          );
          if (Option.isNone(exitedGracefully)) {
            yield* Effect.sync(() => {
              closeStdin();
            });
            // Killing the runner closes the Job handle, triggering JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
            yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
          }
        }).pipe(
          Effect.ensuring(Deferred.succeed(terminatedDeferred, undefined).pipe(Effect.ignore)),
        );
      }),
    ).pipe(Effect.withSpan("BuildIsolation.terminate"));

    const exitDeferred = yield* Deferred.make<number>();
    let waitingExit = false;

    const waitExit = Effect.gen(function* () {
      if (waitingExit) {
        return yield* Deferred.await(exitDeferred);
      }
      waitingExit = true;
      const status = yield* child.exitStatus.pipe(
        Effect.orElseSucceed(() => ({
          _tag: "Exited" as const,
          code: ChildProcessSpawner.ExitCode(1),
        })),
      );
      yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
        concurrency: "unbounded",
      }).pipe(Effect.timeoutOption(Duration.millis(DETACHED_PIPE_DRAIN_FALLBACK_MS)));
      const exitedInfo = Option.flatten(
        yield* Deferred.await(exitedDeferred).pipe(
          Effect.timeoutOption(EXITED_MESSAGE_GRACE_TIMEOUT),
        ),
      );
      const rawExitCode = Option.isSome(exitedInfo)
        ? exitedInfo.value.exitCode
        : status._tag === "Exited"
          ? status.code
          : 1;
      const exitCode = framingError !== undefined && rawExitCode === 0 ? 1 : rawExitCode;
      if (Option.isSome(exitedInfo) && exitedInfo.value.peakBytes !== undefined) {
        recordPeak({ currentBytes: undefined, peakBytes: exitedInfo.value.peakBytes });
      }
      yield* Scope.close(buildScope, Exit.void);
      yield* Deferred.succeed(exitDeferred, exitCode).pipe(Effect.ignore);
      return exitCode;
    }).pipe(Effect.withSpan("BuildIsolation.waitExit"));

    return {
      pid: childPid,
      waitExit,
      terminate,
      readMemory,
    } satisfies IsolatedBuildHandle;
  });

  return BuildIsolation.of({
    backend: "windows-job",
    slice: config.slice,
    cleanupLeftovers: Effect.void,
    spawn: spawnBuild,
  });
});
