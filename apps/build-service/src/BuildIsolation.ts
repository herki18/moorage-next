import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { spawnBuildProcess, type OutputStream } from "./BuildProcess.ts";

// One slice per state dir: startup kills everything left in it, so two services must never share one.
// Dashes nest slices: this one sits directly under app.slice, because its CPU weight only counts
// against its siblings and they have to be the other programs.
export const ownedBuildSlice = (stateDir: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(stateDir)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `app-mooragebuilds_${hash.toString(16).padStart(16, "0").slice(0, 12)}.slice`;
};

const SLICE_NAME = /^[A-Za-z0-9_-]+\.slice$/;

// The weight T3 Code gives all agents together, against the usual 100 and the server's 1000. The
// share is split between a few builds here and among all busy agents there, so queueing never makes
// a build slower, and slots free sooner. Lower, a build would crawl whenever agents are busy.
const BUILDS_CPU_WEIGHT = 10;

// When the whole computer runs out, the kernel ends the process with the highest score. Agents have
// 300, and one step is about 0.1% of memory and swap, so this outweighs any size an agent can reach.
const BUILD_OOM_SCORE_ADJUST = "700";

const DETACHED_PIPE_DRAIN_FALLBACK_MS = 1_000;
const SYSTEMCTL_TIMEOUT = Duration.seconds(5);
const SYSTEMCTL_STOP_TIMEOUT = Duration.seconds(30);
const SCOPE_WAIT_ATTEMPTS = 20;
const SCOPE_WAIT_INTERVAL = Duration.millis(50);

export class BuildIsolationSpawnError extends Schema.TaggedError<BuildIsolationSpawnError>()(
  "BuildIsolationSpawnError",
  {
    buildId: Schema.Int,
    real: Schema.String,
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to spawn isolated build ${this.buildId} (${this.real}) in ${this.cwd}.`;
  }
}

export interface BuildScopeMemory {
  readonly currentBytes: number | undefined;
  readonly peakBytes: number | undefined;
  /** The kernel's own peak: never missed between two samples, but it counts file cache too. */
  readonly peakWithCacheBytes?: number | undefined;
}

export type BuildIsolationBackend = "systemd-scope" | "process-group";

export interface BuildIsolationConfig {
  readonly slice: string;
  readonly mode?: "auto" | "process-group" | undefined;
}

export interface BuildSpawnInput {
  readonly buildId: number;
  readonly real: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** A limit the caller was already under, which its build would otherwise escape. */
  readonly memoryLimitBytes?: number | undefined;
  readonly onOutput: (stream: OutputStream, data: Uint8Array) => void;
  /** Reading more waits for this, which slows the build down to the pace of whoever reads it. */
  readonly awaitReaders?: (() => Effect.Effect<void> | undefined) | undefined;
}

export interface IsolatedBuildHandle {
  readonly pid: number | undefined;
  readonly waitExit: Effect.Effect<number>;
  readonly terminate: Effect.Effect<void>;
  readonly readMemory: Effect.Effect<BuildScopeMemory | undefined>;
  /** Processor time everything in the build has used, or undefined where that can't be measured. */
  readonly readCpuMs: Effect.Effect<number | undefined>;
  /** Whether the kernel ended the build for reaching a memory limit. Settled once `waitExit` is. */
  readonly ranOutOfMemory: Effect.Effect<boolean>;
  /** Stops reading, so the build finds that stream closed as in `build | head`. */
  readonly closeOutput: (stream: OutputStream) => Effect.Effect<void>;
}

export class BuildIsolation extends Context.Service<
  BuildIsolation,
  {
    readonly backend: BuildIsolationBackend;
    readonly slice: string;
    readonly cleanupLeftovers: Effect.Effect<void>;
    /** Limits all builds together. A process-group fallback can't limit anything, so it does nothing there. */
    readonly limitTotalMemory: (bytes: number) => Effect.Effect<void>;
    readonly spawn: (
      input: BuildSpawnInput,
    ) => Effect.Effect<IsolatedBuildHandle, BuildIsolationSpawnError>;
  }
>()("@t3tools/build-service/BuildIsolation") {}

const nonEmptyOption = (value: Option.Option<string>): string | undefined =>
  Option.match(value, {
    onNone: () => undefined,
    onSome: (raw) => {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    },
  });

const parseKeyValues = (text: string): Map<string, string> => {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) {
      values.set(line.slice(0, index), line.slice(index + 1).trim());
    }
  }
  return values;
};

const parseCgroupCounter = (text: string, key: string): number | undefined => {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
};

const parseCgroupBytes = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
};

const killProcessGroupSync = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
};

let unitSequence = 0;

const unitNameForBuild = (buildId: number): string => {
  unitSequence += 1;
  return `moorage-build-${process.pid}-${buildId}-${unitSequence}.scope`;
};

const collectBytes = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
): Effect.Effect<string> =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => Buffer.concat(chunks).toString("utf8")),
    Effect.orElseSucceed(() => ""),
  );

const resolveExecutableOnPath = Effect.fn("BuildIsolation.resolveExecutableOnPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  name: string,
  pathEnv: string | undefined,
) {
  const dirs = (pathEnv ?? "").split(":").filter((d) => d.length > 0);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    const stat = yield* fs.stat(candidate).pipe(Effect.option);
    if (stat._tag === "Some" && stat.value.type === "File" && (stat.value.mode & 0o111) !== 0) {
      return candidate;
    }
  }
  return undefined;
});

interface SystemdRuntime {
  readonly systemdRun: string;
  readonly systemctl: string;
  readonly xdgRuntimeDir: string;
  readonly keepArguments: ReadonlyArray<string>;
  sliceControlGroup: string | undefined;
}

interface ToolRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const make = Effect.fn("BuildIsolation.make")(function* (config: BuildIsolationConfig) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layerScope = yield* Scope.Scope;

  const slice = config.slice;
  if (!SLICE_NAME.test(slice)) {
    return yield* Effect.die(new Error(`Invalid build slice name: ${slice}`));
  }
  const mode = config.mode ?? "auto";

  const hostPath = nonEmptyOption(yield* Config.option(Config.String("PATH")));
  const xdgRuntimeDir = nonEmptyOption(yield* Config.option(Config.String("XDG_RUNTIME_DIR")));
  const dbusAddress = nonEmptyOption(
    yield* Config.option(Config.String("DBUS_SESSION_BUS_ADDRESS")),
  );
  const hostHome = nonEmptyOption(yield* Config.option(Config.String("HOME")));

  const helperEnv: Record<string, string> = {};
  if (hostPath !== undefined) helperEnv.PATH = hostPath;
  if (xdgRuntimeDir !== undefined) helperEnv.XDG_RUNTIME_DIR = xdgRuntimeDir;
  if (dbusAddress !== undefined) helperEnv.DBUS_SESSION_BUS_ADDRESS = dbusAddress;
  if (hostHome !== undefined) helperEnv.HOME = hostHome;

  // Helper shared under BuildIsolation operation spans.
  const runTool = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    timeout: Duration.Duration = SYSTEMCTL_TIMEOUT,
  ): Effect.fn.Return<Option.Option<ToolRunResult>> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, [...args], {
            env: helperEnv,
            extendEnv: false,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: Duration.seconds(1),
          }),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return { code, stdout, stderr } satisfies ToolRunResult;
      }),
    ).pipe(
      Effect.timeoutOption(timeout),
      Effect.orElseSucceed(() => Option.none<ToolRunResult>()),
    );
  });

  const readCgroupFile = (controlGroup: string, file: string) =>
    fs
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  const readCgroupMemory = Effect.fn("BuildIsolation.readCgroupMemory")(function* (
    controlGroup: string,
  ): Effect.fn.Return<BuildScopeMemory | undefined> {
    if (controlGroup.length === 0) return undefined;
    const [currentRaw, stat, peakRaw] = yield* Effect.all(
      [
        readCgroupFile(controlGroup, "memory.current"),
        readCgroupFile(controlGroup, "memory.stat"),
        readCgroupFile(controlGroup, "memory.peak"),
      ],
      { concurrency: "unbounded" },
    );
    const chargedBytes = parseCgroupBytes(currentRaw);
    if (chargedBytes === undefined) return undefined;
    // The kernel drops these whenever memory is wanted. Files in tmpfs count as shmem, not here:
    // they stay in memory. memory.peak can't leave the cache out, so the peak comes from sampling.
    let droppableBytes = 0;
    for (const key of ["active_file", "inactive_file", "slab_reclaimable"]) {
      droppableBytes += parseCgroupCounter(stat, key) ?? 0;
    }
    const currentBytes = Math.max(0, chargedBytes - droppableBytes);
    return {
      currentBytes,
      peakBytes: undefined,
      peakWithCacheBytes: parseCgroupBytes(peakRaw),
    } satisfies BuildScopeMemory;
  });

  const probeSystemd = Effect.fn("BuildIsolation.probeSystemd")(function* (): Effect.fn.Return<
    SystemdRuntime | undefined
  > {
    if (mode === "process-group") {
      return undefined;
    }
    if (xdgRuntimeDir === undefined) {
      yield* Effect.logWarning(
        "Systemd user scopes are unavailable; falling back to process groups, which can't limit or measure a build's memory.",
        { reason: "missing-xdg-runtime-dir", slice },
      );
      return undefined;
    }
    const systemdRun = yield* resolveExecutableOnPath(fs, path, "systemd-run", hostPath);
    const systemctl = yield* resolveExecutableOnPath(fs, path, "systemctl", hostPath);
    if (systemdRun === undefined || systemctl === undefined) {
      yield* Effect.logWarning(
        "Systemd user scopes are unavailable; falling back to process groups, which can't limit or measure a build's memory.",
        { reason: "missing-systemd-tools", slice },
      );
      return undefined;
    }

    const probe = (options: ReadonlyArray<string>) =>
      runTool(systemdRun, [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--no-ask-password",
        ...options,
        "--property=TimeoutStopSec=5s",
        `--slice=${slice}`,
        "--",
        "true",
      ]);
    // Newer versions replace ${name} and $$ in the command of a scope unless told not to. Those from
    // before the option existed never touched a scope's command.
    let keepArguments: ReadonlyArray<string> = ["--expand-environment=no"];
    let probeRun = yield* probe(keepArguments);
    if (probeRun._tag === "None" || probeRun.value.code !== 0) {
      keepArguments = [];
      probeRun = yield* probe(keepArguments);
    }
    const probeShow =
      probeRun._tag === "Some" && probeRun.value.code === 0
        ? yield* runTool(systemctl, [
            "--user",
            "show",
            slice,
            "--property=ActiveState,ControlGroup",
          ])
        : Option.none<ToolRunResult>();

    if (probeShow._tag === "None" || probeShow.value.code !== 0) {
      yield* Effect.logWarning(
        "Systemd user scopes are unavailable; falling back to process groups, which can't limit or measure a build's memory.",
        { reason: "no-user-manager", slice },
      );
      return undefined;
    }

    const sliceControlGroup =
      parseKeyValues(probeShow.value.stdout).get("ControlGroup") || undefined;

    return {
      systemdRun,
      systemctl,
      xdgRuntimeDir,
      keepArguments,
      sliceControlGroup,
    } satisfies SystemdRuntime;
  });

  const systemd = yield* probeSystemd();

  const readUnitState = Effect.fn("BuildIsolation.readUnitState")(function* (
    runtime: SystemdRuntime,
    unit: string,
  ) {
    const shown = yield* runTool(runtime.systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,ControlGroup,Result",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const values = parseKeyValues(shown.value.stdout);
    const controlGroup = values.get("ControlGroup") ?? "";
    const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    const populated = parseCgroupCounter(cgroupEvents, "populated");
    return {
      loadState: values.get("LoadState") ?? "",
      activeState: values.get("ActiveState") ?? "",
      controlGroup,
      populated,
      outOfMemory: values.get("Result") === "oom-kill",
    };
  });

  const isUnitGone = (
    state:
      | {
          readonly loadState: string;
          readonly activeState: string;
          readonly populated: number | undefined;
        }
      | undefined,
  ): boolean =>
    state === undefined ||
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed";

  const killCgroup = (controlGroup: string) =>
    controlGroup.length === 0
      ? Effect.succeed(false)
      : fs.writeFileString(path.join("/sys/fs/cgroup", controlGroup, "cgroup.kill"), "1").pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

  /** Returns whether the scope ran out of memory; a failed unit is only forgotten after reading that. */
  const killAndWaitScope = Effect.fn("BuildIsolation.killAndWaitScope")(function* (
    runtime: SystemdRuntime,
    unit: string,
  ) {
    const initial = yield* readUnitState(runtime, unit);
    if (isUnitGone(initial)) {
      if (initial?.activeState === "failed") {
        yield* runTool(runtime.systemctl, ["--user", "reset-failed", unit]);
      }
      return initial?.outOfMemory ?? false;
    }
    // The process can be gone before systemd has noted why; the kernel's own count is there already.
    const events = yield* readCgroupFile(initial!.controlGroup, "memory.events");
    let outOfMemory = initial!.outOfMemory || (parseCgroupCounter(events, "oom_kill") ?? 0) > 0;

    // cgroup.kill kills the entire tree atomically on Linux 5.14+; systemctl kill is the fallback.
    const killedByCgroup = yield* killCgroup(initial!.controlGroup);
    if (!killedByCgroup) {
      yield* runTool(runtime.systemctl, ["--user", "kill", "--signal=SIGKILL", unit]);
    }
    yield* runTool(runtime.systemctl, ["--user", "stop", unit], SYSTEMCTL_STOP_TIMEOUT);

    for (let attempt = 0; attempt < SCOPE_WAIT_ATTEMPTS; attempt += 1) {
      const state = yield* readUnitState(runtime, unit);
      outOfMemory ||= state?.outOfMemory ?? false;
      if (isUnitGone(state)) {
        if (state?.activeState === "failed") {
          yield* runTool(runtime.systemctl, ["--user", "reset-failed", unit]);
        }
        return outOfMemory;
      }
      if (attempt === 0) {
        yield* runTool(runtime.systemctl, ["--user", "kill", "--signal=SIGKILL", unit]);
      }
      yield* Effect.sleep(SCOPE_WAIT_INTERVAL);
    }
    return outOfMemory;
  });

  const limitTotalMemory: BuildIsolation["Service"]["limitTotalMemory"] = Effect.fn(
    "BuildIsolation.limitTotalMemory",
  )(function* (bytes) {
    if (systemd === undefined) return;
    const applied = yield* runTool(systemd.systemctl, [
      "--user",
      "set-property",
      "--runtime",
      slice,
      `MemoryMax=${bytes}`,
      "MemorySwapMax=0",
      `CPUWeight=${BUILDS_CPU_WEIGHT}`,
    ]);
    if (applied._tag === "None" || applied.value.code !== 0) {
      yield* Effect.logWarning("Could not limit the memory builds may use together.", {
        slice,
        exitCode: applied._tag === "Some" ? applied.value.code : undefined,
      });
    }
  });

  const cleanupLeftovers: BuildIsolation["Service"]["cleanupLeftovers"] = Effect.gen(function* () {
    if (systemd === undefined) return;
    const state = yield* readUnitState(systemd, slice);
    if (state === undefined || state.activeState !== "active") return;

    const entries =
      state.controlGroup.length > 0
        ? yield* fs
            .readDirectory(path.join("/sys/fs/cgroup", state.controlGroup))
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        : [];
    const leftoverScopes = entries.filter((entry) => entry.endsWith(".scope"));
    if (state.populated === 0 && leftoverScopes.length === 0) return;

    yield* Effect.logWarning("Stopping leftover builds from a previous build service.", {
      slice,
      scopeCount: leftoverScopes.length,
    });

    yield* killCgroup(state.controlGroup);
    for (const scopeUnit of leftoverScopes) {
      yield* runTool(systemd.systemctl, ["--user", "kill", "--signal=SIGKILL", scopeUnit]);
    }
    yield* runTool(systemd.systemctl, ["--user", "kill", "--signal=SIGKILL", slice]);
    const stopped = yield* runTool(
      systemd.systemctl,
      ["--user", "stop", slice],
      SYSTEMCTL_STOP_TIMEOUT,
    );
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not cleanly stop leftover build slice.", {
        slice,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
    }

    for (let attempt = 0; attempt < SCOPE_WAIT_ATTEMPTS; attempt += 1) {
      const after = yield* readUnitState(systemd, slice);
      if (after === undefined || after.activeState !== "active" || after.populated === 0) {
        return;
      }
      yield* Effect.sleep(SCOPE_WAIT_INTERVAL);
    }
  }).pipe(Effect.withSpan("BuildIsolation.cleanupLeftovers"));

  const spawnBuild = Effect.fn("BuildIsolation.spawn")(function* (
    input: BuildSpawnInput,
  ): Effect.fn.Return<IsolatedBuildHandle, BuildIsolationSpawnError> {
    const buildScope = yield* Scope.fork(layerScope);
    const unit = systemd !== undefined ? unitNameForBuild(input.buildId) : undefined;

    const command =
      systemd !== undefined
        ? {
            command: systemd.systemdRun,
            args: [
              "--user",
              "--scope",
              "--quiet",
              // Without --collect a scope that ran out of memory stays loaded until its Result is read.
              "--no-ask-password",
              ...systemd.keepArguments,
              "--property=TimeoutStopSec=5s",
              "--property=OOMPolicy=kill",
              ...(input.memoryLimitBytes !== undefined
                ? [`--property=MemoryMax=${input.memoryLimitBytes}`]
                : []),
              `--slice=${slice}`,
              `--unit=${unit!}`,
              "--",
              input.real,
              ...input.args,
            ],
            cwd: input.cwd,
            env: {
              ...input.env,
              // The startup probe proved the service's runtime dir; a caller's stale one fails the scope.
              XDG_RUNTIME_DIR: systemd.xdgRuntimeDir,
              ...(dbusAddress !== undefined && !input.env.DBUS_SESSION_BUS_ADDRESS
                ? { DBUS_SESSION_BUS_ADDRESS: dbusAddress }
                : {}),
            },
          }
        : { command: input.real, args: input.args, cwd: input.cwd, env: input.env };

    const toSpawnError = (cause: unknown) =>
      new BuildIsolationSpawnError({
        buildId: input.buildId,
        real: input.real,
        cwd: input.cwd,
        cause,
      });

    const child = yield* spawnBuildProcess(command, toSpawnError).pipe(
      Effect.tapError(() => Scope.close(buildScope, Exit.void)),
    );

    const pid = child.pid;
    // systemd-run becomes the build itself, and everything the build starts inherits this.
    yield* fs
      .writeFileString(`/proc/${pid}/oom_score_adj`, BUILD_OOM_SCORE_ADJUST)
      .pipe(Effect.ignore);

    // Once the build has ended only what is left in its pipes remains, which is little: taking that
    // at once frees its place, however slowly it is read.
    const ended = yield* Deferred.make<void>();
    let chunksRead = 0;
    // Helper shared under BuildIsolation.spawn's span.
    const forwardOutput = Effect.fnUntraced(function* (stream: OutputStream) {
      while (true) {
        const chunk = yield* child.read(stream);
        if (chunk === undefined) return;
        chunksRead += 1;
        input.onOutput(stream, chunk);
        const readers = input.awaitReaders?.();
        if (readers !== undefined) yield* Effect.raceFirst(readers, Deferred.await(ended));
      }
    }, Effect.forkIn(buildScope));
    const stdoutFiber = yield* forwardOutput("o");
    const stderrFiber = yield* forwardOutput("e");

    let cachedControlGroup: string | undefined;
    // Helper shared under readMemory's span.
    const sampleLiveMemory = Effect.fnUntraced(function* (): Effect.fn.Return<
      BuildScopeMemory | undefined
    > {
      if (systemd === undefined || unit === undefined) return undefined;
      if (cachedControlGroup === undefined && systemd.sliceControlGroup !== undefined) {
        const directPath = path.join(systemd.sliceControlGroup, unit);
        const directReading = yield* readCgroupMemory(directPath);
        if (directReading !== undefined) {
          cachedControlGroup = directPath;
          return directReading;
        }
      }
      if (cachedControlGroup === undefined) {
        const state = yield* readUnitState(systemd, unit);
        if (state !== undefined && state.controlGroup.length > 0) {
          cachedControlGroup = state.controlGroup;
          systemd.sliceControlGroup ??= path.dirname(state.controlGroup);
        }
      }
      if (cachedControlGroup === undefined) return undefined;
      return yield* readCgroupMemory(cachedControlGroup);
    });

    let terminating = false;
    let outOfMemory = false;
    const terminatedDeferred = yield* Deferred.make<void>();

    const terminate = Effect.uninterruptible(
      Effect.gen(function* () {
        if (terminating) {
          yield* Deferred.await(terminatedDeferred);
          return;
        }
        terminating = true;
        yield* Deferred.succeed(ended, undefined);
        yield* Effect.gen(function* () {
          if (systemd !== undefined && unit !== undefined) {
            outOfMemory = yield* killAndWaitScope(systemd, unit);
            if (child.isRunning()) {
              // Covers the brief window before systemd-run finishes registering the transient scope.
              killProcessGroupSync(pid);
              yield* killAndWaitScope(systemd, unit);
            }
          } else {
            killProcessGroupSync(pid);
          }
        }).pipe(
          Effect.ensuring(Deferred.succeed(terminatedDeferred, undefined).pipe(Effect.ignore)),
        );
      }),
    ).pipe(Effect.withSpan("BuildIsolation.terminate"));

    const readMemory: Effect.Effect<BuildScopeMemory | undefined> =
      systemd === undefined || unit === undefined
        ? Effect.undefined
        : sampleLiveMemory().pipe(Effect.withSpan("BuildIsolation.readMemory"));

    const readCpuMs = Effect.suspend(() =>
      cachedControlGroup === undefined
        ? Effect.undefined
        : readCgroupFile(cachedControlGroup, "cpu.stat").pipe(
            Effect.map((stat) => {
              const micros = parseCgroupCounter(stat, "usage_usec");
              return micros === undefined ? undefined : micros / 1000;
            }),
          ),
    );

    const exitDeferred = yield* Deferred.make<number>();
    let waitingExit = false;

    const waitExit = Effect.gen(function* () {
      if (waitingExit) {
        return yield* Deferred.await(exitDeferred);
      }
      waitingExit = true;
      const ownExitCode = yield* child.exitCode;
      // Kill any detached helpers in the scope/group so pipe writers close while buffered output drains.
      yield* terminate;
      let chunksBefore = -1;
      while (chunksBefore !== chunksRead) {
        chunksBefore = chunksRead;
        const drained = yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
          concurrency: "unbounded",
        }).pipe(Effect.timeoutOption(Duration.millis(DETACHED_PIPE_DRAIN_FALLBACK_MS)));
        if (Option.isSome(drained)) break;
      }
      yield* Scope.close(buildScope, Exit.void);
      child.closeOutput("o");
      child.closeOutput("e");
      // systemd's SIGTERM can reach a process just before the kernel's SIGKILL does.
      const exitCode = outOfMemory && ownExitCode !== 0 ? 137 : ownExitCode;
      yield* Deferred.succeed(exitDeferred, exitCode).pipe(Effect.ignore);
      return exitCode;
    }).pipe(Effect.withSpan("BuildIsolation.waitExit"));

    return {
      pid,
      waitExit,
      terminate,
      readMemory,
      readCpuMs,
      ranOutOfMemory: Effect.sync(() => outOfMemory),
      closeOutput: (stream) => Effect.sync(() => child.closeOutput(stream)),
    } satisfies IsolatedBuildHandle;
  });

  return BuildIsolation.of({
    backend: systemd !== undefined ? "systemd-scope" : "process-group",
    slice,
    cleanupLeftovers,
    limitTotalMemory,
    spawn: spawnBuild,
  });
});

export const layer = (config: BuildIsolationConfig) => Layer.effect(BuildIsolation, make(config));
