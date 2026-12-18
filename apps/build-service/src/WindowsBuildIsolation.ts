// oxlint-disable effecttsgo/node-builtin-import -- Windows Job Object runner communicates over a per-build named pipe via node:net and node:crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  BuildIsolation,
  BuildIsolationSpawnError,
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

let jobPipeSequence = 0;

const nextJobControlPipeName = (buildId: number): string => {
  jobPipeSequence += 1;
  const nonce = NodeCrypto.randomBytes(6).toString("hex");
  return `\\\\.\\pipe\\moorage-job-${process.pid}-${buildId}-${jobPipeSequence}-${nonce}`;
};

const resolveWindowsRunnerPath = Effect.fn("BuildIsolation.resolveWindowsRunnerPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  explicitRunnerPath: string | undefined,
) {
  const envRunner = nonEmptyOption(
    yield* Config.option(Config.String("MOORAGE_BUILD_RUNNER")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    ),
  );
  const execDir = path.dirname(process.execPath);
  const candidates: Array<string> = [];

  if (explicitRunnerPath && explicitRunnerPath.trim().length > 0) {
    candidates.push(explicitRunnerPath.trim());
  }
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
    yield* Effect.logWarning(
      "Windows build-shim runner (t3-build-shim.exe) was not found; falling back to direct child spawn.",
      { slice: config.slice },
    );
    return undefined;
  }

  const spawnBuild = Effect.fn("BuildIsolation.spawnWindowsJob")(function* (
    input: BuildSpawnInput,
  ): Effect.fn.Return<IsolatedBuildHandle, BuildIsolationSpawnError> {
    const buildScope = yield* Scope.fork(layerScope);
    const controlPipe = nextJobControlPipeName(input.buildId);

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

    const connectedDeferred = yield* Deferred.make<NodeNet.Socket>();
    const startedDeferred = yield* Deferred.make<StartedEvent>();
    const exitedDeferred = yield* Deferred.make<ExitedEvent>();

    let observedPeakBytes: number | undefined;
    let controlSocket: NodeNet.Socket | undefined;
    let controlClosed = false;
    let pendingSample: Deferred.Deferred<BuildScopeMemory | undefined> | undefined;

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
            Exit.succeed({
              exitCode: msg.exitCode,
              peakBytes,
            }),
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

    const controlServer = yield* Effect.acquireRelease(
      Effect.callback<NodeNet.Server, BuildIsolationSpawnError>((resume) => {
        const srv = NodeNet.createServer((socket) => {
          if (controlSocket !== undefined) {
            socket.destroy();
            return;
          }
          controlSocket = socket;
          srv.close();
          socket.on("error", () => {});

          let buffer = "";
          socket.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            let idx = buffer.indexOf("\n");
            while (idx >= 0) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (line.length > 0) {
                const decoded = decodeRunnerMessage(line);
                if (Option.isSome(decoded)) {
                  handleControlMessage(decoded.value);
                }
              }
              idx = buffer.indexOf("\n");
            }
          });

          socket.once("close", () => {
            controlClosed = true;
            Deferred.doneUnsafe(
              startedDeferred,
              Exit.succeed({
                ok: false,
                message: "Job runner closed control pipe before starting build.",
              }),
            );
            resolvePendingSample(
              observedPeakBytes !== undefined
                ? { currentBytes: undefined, peakBytes: observedPeakBytes }
                : undefined,
            );
          });

          Deferred.doneUnsafe(connectedDeferred, Exit.succeed(socket));
        });

        srv.once("error", (cause) => {
          resume(Effect.fail(toSpawnError(cause)));
        });
        srv.listen(controlPipe, () => {
          resume(Effect.succeed(srv));
        });
      }),
      (srv) =>
        Effect.sync(() => {
          controlClosed = true;
          try {
            controlSocket?.destroy();
          } catch {
            // Ignore cleanup errors.
          }
          try {
            srv.close();
          } catch {
            // Ignore cleanup errors.
          }
        }),
    ).pipe(
      Scope.provide(buildScope),
      Effect.tapError(() => Scope.close(buildScope, Exit.void).pipe(Effect.ignore)),
    );
    void controlServer;

    const command = ChildProcess.make(
      runnerPath,
      ["--moorage-job-runner", "--control-pipe", controlPipe],
      {
        cwd: input.cwd,
        extendEnv: true,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const child = yield* spawner.spawn(command).pipe(
      Scope.provide(buildScope),
      Effect.mapError(toSpawnError),
      Effect.catchDefect((cause) => Effect.fail(toSpawnError(cause))),
      Effect.tapError(() => Scope.close(buildScope, Exit.void).pipe(Effect.ignore)),
    );

    const stdoutFiber = yield* Stream.runForEach(child.stdout, (chunk) =>
      Effect.sync(() => {
        input.onOutput("o", chunk);
      }),
    ).pipe(Effect.ignore, Effect.forkIn(buildScope));

    const stderrFiber = yield* Stream.runForEach(child.stderr, (chunk) =>
      Effect.sync(() => {
        input.onOutput("e", chunk);
      }),
    ).pipe(Effect.ignore, Effect.forkIn(buildScope));

    const connected = yield* Deferred.await(connectedDeferred).pipe(
      Effect.timeoutOption(RUNNER_HANDSHAKE_TIMEOUT),
    );
    if (Option.isNone(connected)) {
      yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
      return yield* failAndClose(new Error("Timed out waiting for Windows job runner to connect."));
    }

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
    const startPayload = `${startJson}\n`;
    const wroteStart = yield* Effect.sync(() => {
      if (controlClosed || connected.value.destroyed || connected.value.writableEnded) {
        return false;
      }
      connected.value.write(startPayload);
      return true;
    });
    if (!wroteStart) {
      yield* child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
      return yield* failAndClose(new Error("Control pipe closed before sending start request."));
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
      const sock = controlSocket;
      if (sock === undefined || controlClosed || sock.destroyed || sock.writableEnded) {
        return observedPeakBytes !== undefined
          ? { currentBytes: undefined, peakBytes: observedPeakBytes }
          : undefined;
      }
      let waiter = pendingSample;
      if (waiter === undefined) {
        waiter = yield* Deferred.make<BuildScopeMemory | undefined>();
        pendingSample = waiter;
        sock.write('{"type":"sample"}\n');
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
          const sock = controlSocket;
          if (sock !== undefined && !controlClosed && !sock.destroyed && !sock.writableEnded) {
            yield* sampleLiveMemory(TERMINATE_SAMPLE_TIMEOUT);
            if (!controlClosed && !sock.destroyed && !sock.writableEnded) {
              sock.write('{"type":"terminate"}\n');
            }
          }
          const exitedGracefully = yield* child.exitStatus.pipe(
            Effect.as(true),
            Effect.timeoutOption(TERMINATE_EXIT_WAIT_TIMEOUT),
            Effect.orElseSucceed(() => Option.none<boolean>()),
          );
          if (Option.isNone(exitedGracefully)) {
            yield* Effect.sync(() => {
              controlSocket?.destroy();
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
      const exitedInfo = yield* Deferred.await(exitedDeferred).pipe(
        Effect.timeoutOption(EXITED_MESSAGE_GRACE_TIMEOUT),
      );
      const exitCode = Option.isSome(exitedInfo)
        ? exitedInfo.value.exitCode
        : status._tag === "Exited"
          ? status.code
          : 1;
      if (Option.isSome(exitedInfo) && exitedInfo.value.peakBytes !== undefined) {
        recordPeak({ currentBytes: undefined, peakBytes: exitedInfo.value.peakBytes });
      }
      yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
        concurrency: "unbounded",
      }).pipe(Effect.timeoutOption(Duration.millis(DETACHED_PIPE_DRAIN_FALLBACK_MS)));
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
