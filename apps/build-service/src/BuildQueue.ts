// oxlint-disable-next-line effecttsgo/node-builtin-import -- The key for hashing settings has to be random.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  OWNER_REQUESTER,
  canonicalizePath,
  extractRequester,
  extractSubcommand,
  findProjectRoot,
  folderSetsConflict,
  formatBuildCommand,
  formatEstimateKey,
  prepareBuildEnv,
  resolveBuildFolders,
  resolveProjectIdentity,
  type ProjectIdentityInfo,
} from "./BuildEnv.ts";
import {
  changedSettings,
  hashSettings,
  makeFingerprintReader,
  readLockStamp,
  type SettingHashes,
  type SourceFingerprint,
  type SourceLocation,
} from "./BuildFreshness.ts";
import * as BuildEstimateStore from "./BuildEstimateStore.ts";
import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import {
  MAX_LOG_READ_BYTES,
  normalizeQueueReason,
  splitOutputChunks,
  type BuildHistoryEntry,
  type BuildLogReadReply,
  type BuildRecord,
  type BuildRunRequest,
  type BuildServiceSnapshot,
  toBuildTool,
  type BuildState,
  type QueueMode,
} from "@t3tools/build-service-client/protocol";
import * as QueueStateStore from "./QueueStateStore.ts";
import * as SystemMemory from "./SystemMemory.ts";

// Memory decides first. Replaying two days of agents' builds, waits stopped shrinking at four.
export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_REJOIN_TIMEOUT_MS = 600_000;
export const DEFAULT_HANG_TIMEOUT_MS = 20 * 60 * 1000;
export const DEFAULT_KEEP_FREE_BYTES = 4 * BuildEstimateStore.BYTES_PER_GIB;
// On a computer already short of memory, running builds may still grow this much so they can finish,
// but never into the last part: there the kernel would start ending other programs.
const MIN_BUILD_HEADROOM_BYTES = 2 * BuildEstimateStore.BYTES_PER_GIB;
const UNTOUCHABLE_FREE_BYTES = BuildEstimateStore.BYTES_PER_GIB;
// A build stopped before it could start would say nothing about what it needs.
const MIN_TOTAL_LIMIT_BYTES = BuildEstimateStore.BYTES_PER_GIB / 4;
// Smaller moves of the shared limit aren't worth a call to systemd.
const MEMORY_LIMIT_STEP_BYTES = BuildEstimateStore.BYTES_PER_GIB / 4;
// A hung process still wakes up now and then; one that computes uses far more than 1% of a core,
// even on a computer with hundreds of busy threads.
const WORKING_CPU_SHARE = 0.01;
const QUIET_CHECKS_PER_TIMEOUT = 20;
const DEFAULT_MEMORY_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_MEMORY_SAMPLE_INTERVAL_MS = 1_000;
// In fewer samples a short build's real peak is easily missed, so its figure errs on the high side.
const WELL_SAMPLED_COUNT = 10;

// Bounded below SocketServer's 4 MiB caller buffer so a full replay + framing never disconnects a rejoining caller.
const MAX_REPLAY_BUFFER_BYTES = 2 * 1024 * 1024;
const FIRST_MEMORY_SAMPLE_DELAY_MS = 200;
const ALONE_WAITING_REASON = "waiting for caller to rejoin";
const SERVICE_CLOSING_BYPASS_REASON = "the build service is closing";
const SERVICE_CLOSED_RUNNING_NOTICE = "the build service closed; run the command again.";
const STOPPED_FROM_BUILDS_PAGE_REASON = "stopped from the Builds page.";

export interface BuildQueueConfig {
  readonly maxConcurrent?: number | undefined;
  readonly rejoinTimeoutMs?: number | undefined;
  readonly hangTimeoutMs?: number | undefined;
  readonly maxInMemoryHistory?: number | undefined;
  readonly keepFreeBytes?: number | undefined;
  readonly defaultEstimateBytes?: number | undefined;
  readonly memoryCheckIntervalMs?: number | undefined;
  readonly memorySampleIntervalMs?: number | undefined;
}

export interface BuildCaller {
  readonly id: string;
  readonly sendAck: (buildId: number) => void;
  readonly sendOutput: (stream: "o" | "e", data: Uint8Array) => void;
  readonly sendExit: (exitCode: number) => void;
  readonly sendBypass: (reason: string) => void;
  readonly isClosed: () => boolean;
}

export type SubmitOutcome =
  | { readonly _tag: "queued"; readonly buildId: number }
  | { readonly _tag: "joined"; readonly buildId: number }
  | { readonly _tag: "bypassed" };

interface ReplayChunk {
  readonly stream: "o" | "e";
  readonly data: Uint8Array;
}

interface ActiveBuild {
  readonly id: number;
  readonly requester: string;
  readonly tool: string;
  readonly real: string;
  readonly cwd: string;
  readonly folders: ReadonlyArray<string>;
  readonly estimateKey: string;
  readonly minimumEstimateBytes: number;
  readonly firstEstimateBytes: number;
  estimateBytes: number;
  currentMemoryBytes: number | undefined;
  peakMemoryBytes: number | undefined;
  peakWithCacheBytes: number;
  readonly memoryLimitBytes: number | undefined;
  readonly args: ReadonlyArray<string>;
  readonly command: string;
  readonly askedAt: number;
  readonly log: BuildLogStore.BuildLogWriter;
  readonly replayBuffer: Array<ReplayChunk>;
  replayBufferBytes: number;
  replayTruncated: boolean;
  state: BuildState;
  why: string;
  whyKind: string;
  stopReason: string | undefined;
  startedAt: number | undefined;
  lastOutputAt: number | undefined;
  /** The last check that found the build using the processor. */
  lastWorkedAt: number | undefined;
  compiled: boolean;
  endedAt: number | undefined;
  exitCode: number | undefined;
  pendingEnv: Record<string, string> | undefined;
  readonly settings: SettingHashes;
  /** Undefined outside a git repository, where a change to the code can't be noticed. */
  readonly sourceLocation: SourceLocation | undefined;
  /** The code as it was just before the build started. */
  source: SourceFingerprint | undefined;
  /** The lock file as cargo left it when it began to compile. */
  resolvedLock: string | undefined;
  handle: BuildIsolation.IsolatedBuildHandle | undefined;
  aloneFiber: Fiber.Fiber<void, never> | undefined;
  hangFiber: Fiber.Fiber<void, never> | undefined;
  memoryFiber: Fiber.Fiber<void, never> | undefined;
  readonly callers: Set<BuildCaller>;
  readonly heldNotifiedCallers: Set<BuildCaller>;
}

export class BuildQueueClosingError extends Schema.TaggedError<BuildQueueClosingError>()(
  "BuildQueueClosingError",
  {},
) {
  override get message(): string {
    return "Build service is closing.";
  }
}

export class BuildLogNotFoundError extends Schema.TaggedError<BuildLogNotFoundError>()(
  "BuildLogNotFoundError",
  {
    buildId: Schema.Int,
  },
) {
  override get message(): string {
    return `Build ${this.buildId} not found.`;
  }
}

export class BuildQueue extends Context.Service<
  BuildQueue,
  {
    readonly submit: (
      request: BuildRunRequest,
      caller: BuildCaller,
    ) => Effect.Effect<SubmitOutcome, BuildLogStore.BuildLogOpenError>;
    readonly detachCaller: (buildId: number, caller: BuildCaller) => Effect.Effect<void>;
    readonly setMode: (input: {
      readonly mode: QueueMode;
      readonly reason?: string | undefined;
    }) => Effect.Effect<BuildServiceSnapshot, BuildQueueClosingError>;
    readonly stopBuild: (
      buildId: number,
    ) => Effect.Effect<BuildServiceSnapshot, BuildQueueClosingError>;
    readonly readLog: (input: {
      readonly buildId: number;
      readonly offset: number;
      readonly maxBytes: number;
    }) => Effect.Effect<BuildLogReadReply, BuildLogNotFoundError | BuildLogStore.BuildLogReadError>;
    readonly subscribeChanges: (listener: () => void) => () => void;
    readonly subscribeIdle: (listener: () => void) => () => void;
    readonly tryCloseIfIdle: (shouldClose: Effect.Effect<boolean>) => Effect.Effect<boolean>;
    readonly shutdown: Effect.Effect<void>;
    readonly snapshot: Effect.Effect<BuildServiceSnapshot>;
  }
>()("@t3tools/build-service/BuildQueue") {}

const formatHeldNotice = (reason: string | undefined): string =>
  reason !== undefined
    ? `builds are held: ${reason}. Wait here, or come back later and run the same command again.`
    : "builds are held for now. Wait here, or try again later.";

const formatHeldWhy = (reason: string | undefined): string =>
  reason !== undefined ? `builds are held: ${reason}` : "builds are held for now";

const formatMemoryGb = (bytes: number): string =>
  `${(Math.max(0, bytes) / BuildEstimateStore.BYTES_PER_GIB).toFixed(1)} GB`;

const formatHangStopMessage = (hangTimeoutMs: number, cpuMeasured: boolean): string => {
  const what = cpuMeasured ? "no output and no processor use" : "no output";
  if (hangTimeoutMs % 60_000 === 0) {
    const minutes = hangTimeoutMs / 60_000;
    return `stopped: ${what} in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  }
  if (hangTimeoutMs % 1_000 === 0) {
    const seconds = hangTimeoutMs / 1_000;
    return `stopped: ${what} in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  }
  return `stopped: ${what} in ${hangTimeoutMs} ms.`;
};

const formatNames = (names: ReadonlyArray<string>): string =>
  names.length > 3
    ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`
    : names.join(", ");

/** Why a rerun can't take the result of `build`, or undefined when it can. */
const whyNotJoin = (
  build: ActiveBuild,
  settings: SettingHashes,
  source: SourceFingerprint | undefined,
): string | undefined => {
  const changed = changedSettings(build.settings, settings);
  if (changed.length > 0) return `the build settings changed (${formatNames(changed)})`;
  // It hasn't read the code yet.
  if (build.handle === undefined) return undefined;
  if (build.source === undefined || source === undefined) {
    return "git can't tell whether the code changed since it started";
  }
  return source.source === build.source.source &&
    (source.lock === build.source.lock || source.lock === build.resolvedLock)
    ? undefined
    : "the code changed since it started";
};

const argsEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const activeCallerCount = (build: ActiveBuild): number => {
  let count = 0;
  for (const caller of build.callers) {
    if (!caller.isClosed()) count += 1;
  }
  return count;
};

const toBuildRecord = (build: ActiveBuild): BuildRecord => ({
  id: build.id,
  requester: build.requester,
  tool: toBuildTool(build.tool),
  cwd: build.cwd,
  args: build.args,
  command: build.command,
  state: build.state,
  why:
    build.endedAt !== undefined && build.state === "stopped" ? (build.stopReason ?? "") : build.why,
  askedAt: build.askedAt,
  ...(build.startedAt !== undefined ? { startedAt: build.startedAt } : {}),
  ...(build.endedAt !== undefined ? { endedAt: build.endedAt } : {}),
  ...(build.exitCode !== undefined ? { exitCode: build.exitCode } : {}),
  estimateBytes: build.estimateBytes,
  ...(build.state === "building" && build.currentMemoryBytes !== undefined
    ? { currentMemoryBytes: build.currentMemoryBytes }
    : {}),
  ...(build.peakMemoryBytes !== undefined ? { peakMemoryBytes: build.peakMemoryBytes } : {}),
  logPath: build.log.path,
  logBytes: build.log.bytesWritten(),
  ...(build.endedAt === undefined ? { callerCount: activeCallerCount(build) } : {}),
});

const historyEntryToBuildRecord = (entry: BuildHistoryEntry, logBytes: number): BuildRecord => ({
  id: entry.id,
  requester: entry.requester,
  tool: entry.tool,
  cwd: entry.cwd,
  args: entry.args,
  command: entry.command,
  state: entry.state,
  why: entry.why ?? "",
  askedAt: entry.askedAt,
  ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
  endedAt: entry.endedAt,
  exitCode: entry.exitCode,
  ...(entry.estimateBytes !== undefined ? { estimateBytes: entry.estimateBytes } : {}),
  ...(entry.peakMemoryBytes !== undefined ? { peakMemoryBytes: entry.peakMemoryBytes } : {}),
  logPath: entry.logPath,
  logBytes: entry.logBytes ?? logBytes,
});

const appendReplayChunk = (build: ActiveBuild, stream: "o" | "e", piece: Uint8Array) => {
  const copy = new Uint8Array(piece);
  if (copy.length >= MAX_REPLAY_BUFFER_BYTES) {
    build.replayBuffer.length = 0;
    build.replayBuffer.push({
      stream,
      data: copy.subarray(copy.length - MAX_REPLAY_BUFFER_BYTES),
    });
    build.replayBufferBytes = MAX_REPLAY_BUFFER_BYTES;
    build.replayTruncated = true;
    return;
  }
  build.replayBuffer.push({ stream, data: copy });
  build.replayBufferBytes += copy.length;
  while (build.replayBufferBytes > MAX_REPLAY_BUFFER_BYTES && build.replayBuffer.length > 0) {
    const dropped = build.replayBuffer.shift()!;
    build.replayBufferBytes -= dropped.data.length;
    build.replayTruncated = true;
  }
};

export const layer = (config: BuildQueueConfig = {}) =>
  Layer.effect(
    BuildQueue,
    Effect.gen(function* () {
      const isolation = yield* BuildIsolation.BuildIsolation;
      const logStore = yield* BuildLogStore.BuildLogStore;
      const historyStore = yield* BuildHistoryStore.BuildHistoryStore;
      const estimateStore = yield* BuildEstimateStore.BuildEstimateStore;
      const queueStateStore = yield* QueueStateStore.QueueStateStore;
      const systemMemory = yield* SystemMemory.SystemMemory;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const clock = yield* Clock.Clock;
      const scope = yield* Scope.Scope;

      const maxConcurrent = Math.max(1, config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
      const rejoinTimeoutMs = Math.max(1, config.rejoinTimeoutMs ?? DEFAULT_REJOIN_TIMEOUT_MS);
      const hangTimeoutMs = Math.max(1, config.hangTimeoutMs ?? DEFAULT_HANG_TIMEOUT_MS);
      const keepFreeBytes = Math.max(
        0,
        Math.round(config.keepFreeBytes ?? DEFAULT_KEEP_FREE_BYTES),
      );
      const defaultEstimateBytes = Math.max(
        BuildEstimateStore.MIN_ESTIMATE_BYTES,
        Math.round(config.defaultEstimateBytes ?? BuildEstimateStore.DEFAULT_ESTIMATE_BYTES),
      );
      const memoryCheckIntervalMs = Math.max(
        1,
        config.memoryCheckIntervalMs ?? DEFAULT_MEMORY_CHECK_INTERVAL_MS,
      );
      const memorySampleIntervalMs = Math.max(
        1,
        config.memorySampleIntervalMs ?? DEFAULT_MEMORY_SAMPLE_INTERVAL_MS,
      );
      const loadedQueueState = yield* queueStateStore.load.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to load build queue state; starting in running mode.", {
            errorTag: error._tag,
          }).pipe(
            Effect.as({
              mode: "running" as QueueMode,
              reason: undefined,
              changedAt: undefined,
            }),
          ),
        ),
      );
      let mode: QueueMode = loadedQueueState.mode === "draining" ? "paused" : loadedQueueState.mode;
      let modeReason: string | undefined =
        mode === "paused" ? normalizeQueueReason(loadedQueueState.reason) : undefined;
      let modeChangedAt: number | undefined = loadedQueueState.changedAt;
      let modeSaved = true;
      const drainBuildIds = new Set<number>();
      const maxInMemoryHistory = Math.max(
        1,
        config.maxInMemoryHistory ?? BuildHistoryStore.DEFAULT_MAX_IN_MEMORY_HISTORY,
      );

      const loaded = yield* historyStore.load;
      const loadedEstimates = yield* estimateStore.load.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to load build memory estimates; starting from defaults.", {
            errorTag: error._tag,
          }).pipe(Effect.as(new Map<string, BuildEstimateStore.LearnedBuildEstimate>())),
        ),
      );
      const learnedEstimates = new Map<string, BuildEstimateStore.LearnedBuildEstimate>(
        loadedEstimates,
      );
      const settingsKey = NodeCrypto.randomBytes(32);
      const readFingerprint = makeFingerprintReader({ fs, path, spawner });
      const projectIdentityCache = new Map<string, ProjectIdentityInfo>();

      let nextId = loaded.nextId;
      let closing = false;
      const completedRecords: Array<BuildRecord> = [];
      for (const entry of loaded.entries) {
        const logBytes =
          entry.logBytes !== undefined ? entry.logBytes : yield* logStore.statSize(entry.logPath);
        completedRecords.push(historyEntryToBuildRecord(entry, logBytes));
      }
      const activeBuilds: Array<ActiveBuild> = [];
      const changeListeners = new Set<() => void>();
      const idleListeners = new Set<() => void>();
      const notifyChanged = () => {
        for (const listener of changeListeners) {
          listener();
        }
      };
      const notifyIdle = () => {
        for (const listener of idleListeners) {
          listener();
        }
      };
      const isIdleLocked = (): boolean =>
        !activeBuilds.some(
          (b) => b.endedAt === undefined && (b.state === "building" || b.state === "waiting"),
        );
      const gate = yield* Semaphore.make(1);
      const limitGate = yield* Semaphore.make(1);
      let totalLimitBytes: number | undefined;
      let memoryTimerToken: symbol | undefined;
      let memoryTimerFiber: Fiber.Fiber<void, never> | undefined;

      const getEstimateBytes = (
        build: Pick<ActiveBuild, "estimateKey" | "minimumEstimateBytes" | "firstEstimateBytes">,
      ): number =>
        Math.max(
          build.minimumEstimateBytes,
          learnedEstimates.get(build.estimateKey)?.bytes ?? build.firstEstimateBytes,
        );

      // Helper shared under BuildQueue.submit's span.
      const getProjectIdentity = Effect.fnUntraced(function* (canonicalProjectRoot: string) {
        const cached = projectIdentityCache.get(canonicalProjectRoot);
        if (cached !== undefined) return cached;
        const resolved = yield* resolveProjectIdentity({
          spawner,
          fs,
          path,
          canonicalProjectRoot,
        });
        if (resolved.gitTopLevel !== undefined) {
          projectIdentityCache.set(canonicalProjectRoot, resolved);
        }
        return resolved;
      });

      const emitChunk = (build: ActiveBuild, stream: "o" | "e", data: Uint8Array) => {
        if (data.length === 0) return;
        build.log.write(data);
        for (const piece of splitOutputChunks(data)) {
          appendReplayChunk(build, stream, piece);
          for (const caller of build.callers) {
            caller.sendOutput(stream, piece);
          }
        }
        notifyChanged();
      };

      const emitNotice = (build: ActiveBuild, text: string) => {
        emitChunk(build, "e", Buffer.from(`[builds] ${text}\n`, "utf8"));
      };

      const emitCallerNotice = (build: ActiveBuild, caller: BuildCaller, text: string) => {
        const bytes = Buffer.from(`[builds] ${text}\n`, "utf8");
        build.log.write(bytes);
        caller.sendOutput("e", bytes);
        notifyChanged();
      };

      const isBuildHeld = (build: ActiveBuild): boolean =>
        mode === "paused" || (mode === "draining" && !drainBuildIds.has(build.id));

      const notifyHeldCallers = (build: ActiveBuild) => {
        const unnotified: Array<BuildCaller> = [];
        for (const caller of build.callers) {
          if (!caller.isClosed() && !build.heldNotifiedCallers.has(caller)) {
            unnotified.push(caller);
          }
        }
        if (unnotified.length === 0) return;
        const bytes = Buffer.from(`[builds] ${formatHeldNotice(modeReason)}\n`, "utf8");
        build.log.write(bytes);
        for (const caller of unnotified) {
          build.heldNotifiedCallers.add(caller);
          caller.sendOutput("e", bytes);
        }
        notifyChanged();
      };

      const persistQueueStateLocked = Effect.fnUntraced(function* () {
        modeSaved = yield* queueStateStore
          .save({
            mode,
            reason: modeReason,
            changedAt: modeChangedAt,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Failed to persist build queue state.", {
                errorTag: error._tag,
              }).pipe(Effect.as(false)),
            ),
          );
      });

      const buildSnapshotLocked = Effect.fnUntraced(
        function* (): Effect.fn.Return<BuildServiceSnapshot> {
          const running = activeBuilds.filter((b) => b.state === "building");
          for (const build of running) {
            yield* updateBuildMemory(build);
          }
          const memReading = yield* systemMemory.read;
          const freeForBuilds = computeFreeForBuilds(memReading.availableBytes, running);
          const drainRemaining =
            mode === "draining"
              ? activeBuilds.filter((b) => b.endedAt === undefined && drainBuildIds.has(b.id))
                  .length
              : 0;
          return {
            version: 1,
            mode,
            ...(modeReason !== undefined ? { reason: modeReason } : {}),
            ...(modeChangedAt !== undefined ? { changedAt: modeChangedAt } : {}),
            drainRemaining,
            modeSaved,
            maxConcurrent,
            ...(memReading.totalBytes !== undefined
              ? { totalMemoryBytes: Math.max(0, Math.round(memReading.totalBytes)) }
              : {}),
            ...(memReading.availableBytes !== undefined
              ? { availableMemoryBytes: Math.max(0, Math.round(memReading.availableBytes)) }
              : {}),
            keepFreeBytes,
            ...(freeForBuilds !== undefined
              ? { freeForBuildsBytes: Math.max(0, Math.round(freeForBuilds)) }
              : {}),
            builds: [...completedRecords, ...activeBuilds.map(toBuildRecord)],
          } satisfies BuildServiceSnapshot;
        },
      );

      // Helpers shared under BuildQueue operations' spans.
      const cancelAloneTimer = Effect.fnUntraced(function* (build: ActiveBuild) {
        const fiber = build.aloneFiber;
        if (fiber === undefined) return;
        build.aloneFiber = undefined;
        yield* Fiber.interrupt(fiber);
      });

      const cancelHangTimer = Effect.fnUntraced(function* (build: ActiveBuild) {
        const fiber = build.hangFiber;
        if (fiber === undefined) return;
        build.hangFiber = undefined;
        yield* Fiber.interrupt(fiber);
      });

      const cancelMemorySampler = Effect.fnUntraced(function* (build: ActiveBuild) {
        const fiber = build.memoryFiber;
        if (fiber === undefined) return;
        build.memoryFiber = undefined;
        yield* Fiber.interrupt(fiber);
      });

      const updateBuildMemory = Effect.fnUntraced(function* (build: ActiveBuild) {
        const handle = build.handle;
        if (handle === undefined) return;
        const reading = yield* handle.readMemory;
        if (reading === undefined) return;
        build.peakWithCacheBytes = Math.max(
          build.peakWithCacheBytes,
          reading.peakWithCacheBytes ?? 0,
        );
        let changed = false;
        if (reading.currentBytes !== undefined) {
          const current = Math.max(0, Math.round(reading.currentBytes));
          if (build.currentMemoryBytes !== current) {
            build.currentMemoryBytes = current;
            changed = true;
          }
          const nextPeak =
            build.peakMemoryBytes === undefined
              ? current
              : Math.max(build.peakMemoryBytes, current);
          if (build.peakMemoryBytes !== nextPeak) {
            build.peakMemoryBytes = nextPeak;
            changed = true;
          }
        }
        if (reading.peakBytes !== undefined) {
          const peak = Math.max(0, Math.round(reading.peakBytes));
          const nextPeak =
            build.peakMemoryBytes === undefined ? peak : Math.max(build.peakMemoryBytes, peak);
          if (build.peakMemoryBytes !== nextPeak) {
            build.peakMemoryBytes = nextPeak;
            changed = true;
          }
        }
        if (changed) {
          notifyChanged();
        }
      });

      // Other programs grow and shrink while builds run, so the shared limit follows them.
      const syncTotalMemoryLimit = Effect.fnUntraced(function* () {
        const running = activeBuilds.filter((b) => b.state === "building");
        for (const build of running) {
          yield* updateBuildMemory(build);
        }
        const availableBytes = yield* systemMemory.availableBytes;
        if (availableBytes === undefined) return;
        const inUse = running.reduce((sum, b) => sum + (b.currentMemoryBytes ?? 0), 0);
        const headroom = Math.max(
          0,
          Math.floor(availableBytes - keepFreeBytes),
          Math.min(MIN_BUILD_HEADROOM_BYTES, Math.floor(availableBytes - UNTOUCHABLE_FREE_BYTES)),
        );
        const next = Math.max(MIN_TOTAL_LIMIT_BYTES, inUse + headroom);
        if (
          totalLimitBytes !== undefined &&
          Math.abs(next - totalLimitBytes) < MEMORY_LIMIT_STEP_BYTES
        ) {
          return;
        }
        yield* isolation.limitTotalMemory(next);
        totalLimitBytes = next;
      }, limitGate.withPermit);

      const computeFreeForBuilds = (
        availableBytes: number | undefined,
        runningBuilds: ReadonlyArray<ActiveBuild>,
      ): number | undefined => {
        if (availableBytes === undefined) return undefined;
        let unallocatedReserve = 0;
        for (const other of runningBuilds) {
          const current = other.currentMemoryBytes ?? 0;
          unallocatedReserve += Math.max(0, other.estimateBytes - current);
        }
        return availableBytes - keepFreeBytes - unallocatedReserve;
      };

      const syncMemoryTimerLocked = Effect.fnUntraced(function* (
        needed: boolean,
        callerToken?: symbol,
      ) {
        if (needed && !closing) {
          if (memoryTimerToken !== undefined) return;
          const token = Symbol("memory-timer");
          memoryTimerToken = token;
          memoryTimerFiber = yield* Effect.gen(function* () {
            while (memoryTimerToken === token && !closing) {
              yield* Effect.sleep(Duration.millis(memoryCheckIntervalMs));
              if (memoryTimerToken !== token || closing) break;
              // Only the body is uninterruptible: the wait for the gate must stay interruptible,
              // since admits stop this fiber while holding the gate.
              yield* gate.withPermit(admitLocked(token).pipe(Effect.uninterruptible));
            }
          }).pipe(Effect.forkIn(scope));
          return;
        }
        memoryTimerToken = undefined;
        const fiber = memoryTimerFiber;
        memoryTimerFiber = undefined;
        if (fiber !== undefined && callerToken === undefined) {
          yield* Fiber.interrupt(fiber);
        }
      });

      const removeActiveBuild = (build: ActiveBuild) => {
        const idx = activeBuilds.indexOf(build);
        if (idx >= 0) {
          activeBuilds.splice(idx, 1);
        }
      };

      const recordCompleted = (build: ActiveBuild) => {
        completedRecords.push(toBuildRecord(build));
        while (completedRecords.length > maxInMemoryHistory) {
          completedRecords.shift();
        }
      };

      const finishBuildLocked = Effect.fn("BuildQueue.finishBuild")(function* (
        build: ActiveBuild,
        exitCode: number,
        forcedState?: "stopped",
        options?: { readonly readmit?: boolean; readonly stopReason?: string },
      ): Effect.fn.Return<void> {
        if (build.endedAt !== undefined) return;

        const endedAt = yield* Clock.currentTimeMillis;
        build.endedAt = endedAt;
        build.exitCode = exitCode;
        build.why = "";
        build.whyKind = "";
        build.stopReason = options?.stopReason;
        build.pendingEnv = undefined;
        build.replayBuffer.length = 0;
        build.replayBufferBytes = 0;
        const finalState: "passed" | "failed" | "stopped" =
          forcedState ?? (exitCode === 0 ? "passed" : "failed");
        build.state = finalState;

        yield* cancelAloneTimer(build);
        yield* cancelHangTimer(build);
        yield* cancelMemorySampler(build);

        const handle = build.handle;
        if (handle !== undefined) {
          yield* updateBuildMemory(build);
          build.handle = undefined;
          yield* handle.terminate;
        }
        build.currentMemoryBytes = undefined;

        if (
          build.startedAt !== undefined &&
          build.peakMemoryBytes !== undefined &&
          build.peakMemoryBytes > 0
        ) {
          const current = learnedEstimates.get(build.estimateKey);
          const durationMs = endedAt - build.startedAt;
          const isWellSampled = durationMs >= WELL_SAMPLED_COUNT * memorySampleIntervalMs;
          const next = BuildEstimateStore.learnEstimate({
            current,
            defaultEstimateBytes: build.firstEstimateBytes,
            measuredPeakBytes: isWellSampled
              ? build.peakMemoryBytes
              : Math.max(build.peakMemoryBytes, build.peakWithCacheBytes),
            durationMs,
            succeeded: finalState === "passed" && exitCode === 0,
            didFullWork: build.tool === "cargo" ? build.compiled : undefined,
            now: endedAt,
          });
          if (next !== undefined && next !== current) {
            learnedEstimates.set(build.estimateKey, next);
            yield* estimateStore.save(learnedEstimates).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to persist build memory estimates.", {
                  buildId: build.id,
                  errorTag: error._tag,
                }),
              ),
            );
          }
        }

        yield* build.log.close;

        const entry: BuildHistoryEntry = {
          id: build.id,
          requester: build.requester,
          tool: toBuildTool(build.tool),
          cwd: build.cwd,
          args: build.args,
          command: build.command,
          state: finalState,
          ...(finalState === "stopped" && options?.stopReason !== undefined
            ? { why: options.stopReason }
            : {}),
          askedAt: build.askedAt,
          ...(build.startedAt !== undefined ? { startedAt: build.startedAt } : {}),
          endedAt,
          exitCode,
          estimateBytes: build.estimateBytes,
          ...(build.peakMemoryBytes !== undefined
            ? { peakMemoryBytes: build.peakMemoryBytes }
            : {}),
          logPath: build.log.path,
          logBytes: build.log.bytesWritten(),
        };

        yield* historyStore.append(entry).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to persist build history entry.", {
              buildId: build.id,
              errorTag: error._tag,
            }),
          ),
        );

        removeActiveBuild(build);
        recordCompleted(build);

        drainBuildIds.delete(build.id);
        if (!closing && mode === "draining" && drainBuildIds.size === 0) {
          mode = "paused";
          modeChangedAt = endedAt;
          yield* persistQueueStateLocked();
        }

        if (!closing && options?.readmit !== false) {
          yield* admitLocked();
        }

        for (const caller of build.callers) {
          caller.sendExit(exitCode);
        }
        build.callers.clear();
        build.heldNotifiedCallers.clear();
        notifyChanged();
        if (!closing && isIdleLocked()) {
          notifyIdle();
        }
      });

      const startBuildLocked = Effect.fn("BuildQueue.startBuild")(function* (
        build: ActiveBuild,
      ): Effect.fn.Return<void> {
        const now = yield* Clock.currentTimeMillis;
        const hadWaited = build.why.length > 0;
        build.state = "building";
        build.why = "";
        build.whyKind = "";
        build.startedAt = now;
        build.lastOutputAt = now;
        yield* cancelAloneTimer(build);

        const waitedSeconds = Math.max(0, Math.round((now - build.askedAt) / 1000));
        if (hadWaited || waitedSeconds >= 1) {
          emitNotice(build, `started after waiting ${waitedSeconds} s.`);
        }

        const location = build.sourceLocation;
        if (location === undefined) {
          yield* launchLocked(build, { readmit: false });
          return;
        }
        // git can take seconds in a large repository, so the build holds its place, not the gate.
        yield* readFingerprint(location).pipe(
          Effect.flatMap((source) => {
            build.source = source;
            return gate.withPermit(launchLocked(build).pipe(Effect.uninterruptible));
          }),
          Effect.forkIn(scope),
        );
      });

      const launchLocked = Effect.fn("BuildQueue.launch")(function* (
        build: ActiveBuild,
        options?: { readonly readmit?: boolean },
      ): Effect.fn.Return<void> {
        if (build.endedAt !== undefined) return;

        // Drop env from the build record immediately before spawning so neither running nor finished builds retain it.
        const spawnEnv = build.pendingEnv ?? {};
        build.pendingEnv = undefined;

        if (build.memoryLimitBytes !== undefined && isolation.backend === "process-group") {
          emitNotice(
            build,
            `this computer can't hold the build to the ${formatMemoryGb(build.memoryLimitBytes)} limit it was started under.`,
          );
        }
        yield* syncTotalMemoryLimit();

        const spawned = yield* isolation
          .spawn({
            buildId: build.id,
            real: build.real,
            cwd: build.cwd,
            args: build.args,
            env: spawnEnv,
            memoryLimitBytes: build.memoryLimitBytes,
            onOutput: (stream, data) => {
              if (data.length === 0) return;
              build.lastOutputAt = clock.currentTimeMillisUnsafe();
              if (
                build.tool === "cargo" &&
                !build.compiled &&
                /Compiling|Checking|Documenting/.test(Buffer.from(data).toString("utf8"))
              ) {
                build.compiled = true;
                if (build.source !== undefined) {
                  build.resolvedLock = readLockStamp(build.sourceLocation!);
                }
              }
              emitChunk(build, stream, data);
            },
          })
          .pipe(
            Effect.map((handle) => ({ ok: true as const, handle })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

        if (!spawned.ok) {
          emitNotice(build, `could not start ${build.tool}.`);
          yield* finishBuildLocked(build, 127, undefined, options);
          return;
        }

        build.handle = spawned.handle;

        const firstSampleDelayMs = Math.min(FIRST_MEMORY_SAMPLE_DELAY_MS, memorySampleIntervalMs);
        build.memoryFiber = yield* Effect.gen(function* () {
          if (firstSampleDelayMs < memorySampleIntervalMs) {
            yield* Effect.sleep(Duration.millis(firstSampleDelayMs));
            if (build.endedAt !== undefined || build.state !== "building") return;
            yield* syncTotalMemoryLimit();
          }
          while (build.endedAt === undefined && build.state === "building") {
            yield* Effect.sleep(Duration.millis(memorySampleIntervalMs));
            if (build.endedAt !== undefined || build.state !== "building") return;
            yield* syncTotalMemoryLimit();
          }
        }).pipe(Effect.forkIn(scope));

        const handle = spawned.handle;
        const quietCheckMs = Math.max(1, hangTimeoutMs / QUIET_CHECKS_PER_TIMEOUT);
        const isQuiet = (now: number) =>
          now - Math.max(build.lastOutputAt ?? now, build.lastWorkedAt ?? 0) >= hangTimeoutMs;
        build.hangFiber = yield* Effect.gen(function* () {
          let checkedAt = yield* Clock.currentTimeMillis;
          let cpuMs = yield* handle.readCpuMs;
          while (build.endedAt === undefined && build.state === "building") {
            yield* Effect.sleep(Duration.millis(quietCheckMs));
            const now = yield* Clock.currentTimeMillis;
            const nextCpuMs = yield* handle.readCpuMs;
            if (
              nextCpuMs !== undefined &&
              nextCpuMs - (cpuMs ?? 0) >= (now - checkedAt) * WORKING_CPU_SHARE
            ) {
              build.lastWorkedAt = now;
            }
            checkedAt = now;
            cpuMs = nextCpuMs ?? cpuMs;
            if (!isQuiet(now)) continue;
            yield* gate.withPermit(
              Effect.gen(function* () {
                if (build.endedAt !== undefined || build.state !== "building") return;
                if (!isQuiet(yield* Clock.currentTimeMillis)) return;
                // Clear before stopping so finishBuildLocked does not self-interrupt.
                build.hangFiber = undefined;
                yield* stopBuildLocked(
                  build,
                  formatHangStopMessage(hangTimeoutMs, cpuMs !== undefined),
                  { exitCode: 124 },
                );
              }).pipe(Effect.uninterruptible),
            );
          }
        }).pipe(Effect.forkIn(scope));

        yield* spawned.handle.waitExit.pipe(
          Effect.zip(spawned.handle.ranOutOfMemory),
          Effect.flatMap(([exitCode, ranOutOfMemory]) =>
            gate.withPermit(
              (ranOutOfMemory && exitCode !== 0
                ? stopForMemoryLocked(build, exitCode)
                : finishBuildLocked(build, exitCode)
              ).pipe(Effect.uninterruptible),
            ),
          ),
          Effect.forkIn(scope),
        );
        notifyChanged();
      });

      const admitLocked = Effect.fn("BuildQueue.admit")(function* (
        callerToken?: symbol,
      ): Effect.fn.Return<void> {
        if (closing || mode === "off") {
          yield* syncMemoryTimerLocked(false, callerToken);
          return;
        }
        const waiting = activeBuilds.filter((b) => b.state === "waiting");
        const heldWaiting: Array<ActiveBuild> = [];
        const eligibleWaiting: Array<ActiveBuild> = [];
        for (const build of waiting) {
          if (isBuildHeld(build)) {
            heldWaiting.push(build);
          } else {
            eligibleWaiting.push(build);
          }
        }

        for (const build of heldWaiting) {
          if (![...build.callers].some((c) => !c.isClosed())) {
            build.why = ALONE_WAITING_REASON;
            build.whyKind = "alone";
            continue;
          }
          build.why = formatHeldWhy(modeReason);
          build.whyKind = "held";
          notifyHeldCallers(build);
        }

        const hasActiveWaiter = eligibleWaiting.some((b) =>
          [...b.callers].some((c) => !c.isClosed()),
        );
        if (!hasActiveWaiter) {
          for (const build of eligibleWaiting) {
            build.why = ALONE_WAITING_REASON;
            build.whyKind = "alone";
          }
          yield* syncMemoryTimerLocked(false, callerToken);
          return;
        }

        const initiallyRunning = activeBuilds.filter((b) => b.state === "building");
        for (const runningBuild of initiallyRunning) {
          yield* updateBuildMemory(runningBuild);
        }
        const availableBytes = yield* systemMemory.availableBytes;

        let blockedByConcurrency = false;
        let blockedByMemory = false;
        let anyWaitingForMemory = false;
        // Builds that still wait keep newer ones out of their folders. Otherwise a build that needs a
        // whole project would be passed forever by builds of its parts.
        const waitingAhead: Array<ActiveBuild> = [];

        for (const build of eligibleWaiting) {
          if (build.state !== "waiting") continue;
          build.estimateBytes = getEstimateBytes(build);

          // An abandoned waiting build keeps its queue slot for rejoin but lets active callers pass ahead.
          if (![...build.callers].some((c) => !c.isClosed())) {
            build.why = ALONE_WAITING_REASON;
            build.whyKind = "alone";
            continue;
          }

          const running = activeBuilds.filter((b) => b.state === "building");
          if (running.length === 0) {
            yield* startBuildLocked(build);
            continue;
          }

          const folderConflict = running.find((other) =>
            folderSetsConflict(other.folders, build.folders),
          );
          const reservedBy = waitingAhead.find((other) =>
            folderSetsConflict(other.folders, build.folders),
          );
          let why = "";
          let whyKind = "";
          if (folderConflict !== undefined) {
            why = `build ${folderConflict.id} is still running in this folder`;
            whyKind = `folder:${folderConflict.id}`;
          } else if (reservedBy !== undefined) {
            why = `build ${reservedBy.id} asked for this folder first`;
            whyKind = `reserved:${reservedBy.id}`;
          } else if (blockedByConcurrency || blockedByMemory) {
            why = "an older build goes first";
            whyKind = "older";
          } else if (running.length >= maxConcurrent) {
            why = `${maxConcurrent} ${maxConcurrent === 1 ? "build is" : "builds are"} already running`;
            whyKind = "concurrency";
            blockedByConcurrency = true;
          } else {
            const freeForBuilds = computeFreeForBuilds(availableBytes, running);
            if (freeForBuilds !== undefined && freeForBuilds < build.estimateBytes) {
              why = `needs about ${formatMemoryGb(build.estimateBytes)} of memory, ${formatMemoryGb(freeForBuilds)} is free for builds`;
              whyKind = "memory";
              blockedByMemory = true;
              anyWaitingForMemory = true;
            }
          }

          if (why === "") {
            yield* startBuildLocked(build);
            continue;
          }

          waitingAhead.push(build);
          if (build.why !== why) {
            if (build.whyKind !== whyKind) {
              emitNotice(build, `waiting: ${why}.`);
            }
            build.why = why;
            build.whyKind = whyKind;
            notifyChanged();
          }
        }

        yield* syncMemoryTimerLocked(anyWaitingForMemory, callerToken);
      });

      const stopBuildLocked = Effect.fn("BuildQueue.stopBuildLocked")(function* (
        build: ActiveBuild,
        reason: string,
        options?: { readonly exitCode?: number; readonly readmit?: boolean },
      ) {
        if (build.endedAt !== undefined) return;
        emitNotice(build, reason);
        yield* finishBuildLocked(build, options?.exitCode ?? 130, "stopped", {
          ...options,
          stopReason: reason,
        });
      });

      const stopForMemoryLocked = Effect.fnUntraced(function* (
        build: ActiveBuild,
        exitCode: number,
      ) {
        const callerLimit = build.memoryLimitBytes ?? Infinity;
        const totalLimit = totalLimitBytes ?? Infinity;
        const alone = !activeBuilds.some((b) => b !== build && b.state === "building");
        // Memory can go from little to the limit between two samples.
        const reachedBytes = callerLimit <= totalLimit ? callerLimit : alone ? totalLimit : 0;
        if (reachedBytes < Infinity) {
          build.peakMemoryBytes = Math.max(build.peakMemoryBytes ?? 0, reachedBytes);
        }
        const why =
          callerLimit <= totalLimit && callerLimit < Infinity
            ? ` The command was started under a limit of ${formatMemoryGb(callerLimit)}.`
            : totalLimit < Infinity
              ? ` Builds could use ${formatMemoryGb(totalLimit)} together, to keep the computer usable.`
              : "";
        yield* stopBuildLocked(build, `stopped: out of memory.${why}`, { exitCode });
      });

      const submit: BuildQueue["Service"]["submit"] = Effect.fn("BuildQueue.submit")(
        function* (request, caller) {
          if (closing) {
            caller.sendBypass(SERVICE_CLOSING_BYPASS_REASON);
            return { _tag: "bypassed" } satisfies SubmitOutcome;
          }
          if (
            mode === "off" &&
            !activeBuilds.some((b) => b.endedAt === undefined && b.state === "building")
          ) {
            const bypassed = yield* gate.withPermit(
              Effect.sync(() => {
                if (closing) {
                  caller.sendBypass(SERVICE_CLOSING_BYPASS_REASON);
                  return true;
                }
                if (
                  mode === "off" &&
                  !activeBuilds.some((b) => b.endedAt === undefined && b.state === "building")
                ) {
                  caller.sendBypass("");
                  return true;
                }
                return false;
              }).pipe(Effect.uninterruptible),
            );
            if (bypassed) {
              return { _tag: "bypassed" } satisfies SubmitOutcome;
            }
          }
          const canonicalCwd = yield* canonicalizePath(fs, path, request.cwd);
          const projectRoot = yield* findProjectRoot({
            fs,
            path,
            tool: request.tool,
            canonicalCwd,
          });
          const requester = extractRequester(request.env);
          const preparedEnv = prepareBuildEnv(request.tool, request.env);
          const folders = yield* resolveBuildFolders({
            fs,
            path,
            tool: request.tool,
            lockFolder: request.lockFolder === true,
            canonicalCwd,
            projectRoot,
            args: request.args,
            env: preparedEnv,
          });
          const identity = yield* getProjectIdentity(projectRoot);
          const name = normalizeQueueReason(request.name);
          const minimumEstimateBytes = Math.max(0, request.minimumEstimateBytes ?? 0);
          const firstEstimateBytes = Math.max(
            BuildEstimateStore.MIN_ESTIMATE_BYTES,
            request.firstEstimateBytes ?? (minimumEstimateBytes || defaultEstimateBytes),
          );
          const estimateKey = formatEstimateKey({
            tool: request.tool,
            subcommand: name ?? extractSubcommand(request.tool, request.args),
            projectIdentity: identity.projectIdentity,
            relativeProjectPath: identity.relativeProjectPath,
          });

          const sourceLocation: SourceLocation | undefined =
            identity.gitTopLevel === undefined
              ? undefined
              : { tool: request.tool, gitTopLevel: identity.gitTopLevel, projectRoot, folders };
          const settings = hashSettings(settingsKey, request);
          const isSameCommand = (b: ActiveBuild): boolean =>
            b.endedAt === undefined &&
            b.tool === request.tool &&
            b.cwd === canonicalCwd &&
            b.requester === requester &&
            argsEqual(b.args, request.args);
          const source =
            sourceLocation !== undefined &&
            activeBuilds.some((b) => b.state === "building" && isSameCommand(b))
              ? yield* readFingerprint(sourceLocation)
              : undefined;

          return yield* gate.withPermit(
            Effect.gen(function* () {
              if (closing) {
                caller.sendBypass(SERVICE_CLOSING_BYPASS_REASON);
                return { _tag: "bypassed" } satisfies SubmitOutcome;
              }
              // The newest with these settings first: it is the one this command would return to.
              const reruns = activeBuilds
                .filter(isSameCommand)
                .reverse()
                .toSorted(
                  (a, b) =>
                    Math.min(1, changedSettings(a.settings, settings).length) -
                    Math.min(1, changedSettings(b.settings, settings).length),
                );
              const reasons = reruns.map((b) => whyNotJoin(b, settings, source));
              const existing = reruns[reasons.indexOf(undefined)];

              if (existing !== undefined) {
                yield* cancelAloneTimer(existing);
                caller.sendAck(existing.id);
                if (existing.state === "waiting") {
                  existing.callers.add(caller);
                  if (isBuildHeld(existing)) {
                    emitCallerNotice(existing, caller, "back in the queue at your old place.");
                  } else {
                    const reason =
                      existing.why.length > 0 && existing.why !== ALONE_WAITING_REASON
                        ? `; waiting: ${existing.why}`
                        : "";
                    emitCallerNotice(
                      existing,
                      caller,
                      `back in the queue at your old place${reason}.`,
                    );
                  }
                  yield* admitLocked();
                } else {
                  // Replay buffered output and attach synchronously so no chunk is missed or duplicated at the seam.
                  emitCallerNotice(existing, caller, `joined running build #${existing.id}.`);
                  if (existing.replayTruncated) {
                    caller.sendOutput(
                      "e",
                      Buffer.from(
                        "[builds] earlier output truncated; showing recent output.\n",
                        "utf8",
                      ),
                    );
                  }
                  for (const chunk of existing.replayBuffer) {
                    caller.sendOutput(chunk.stream, chunk.data);
                  }
                  existing.callers.add(caller);
                  notifyChanged();
                }
                return { _tag: "joined", buildId: existing.id } satisfies SubmitOutcome;
              }

              if (mode === "off") {
                caller.sendBypass("");
                return { _tag: "bypassed" } satisfies SubmitOutcome;
              }

              const id = nextId;
              nextId += 1;
              const log = yield* logStore.open(id);
              const askedAt = yield* Clock.currentTimeMillis;

              const build: ActiveBuild = {
                id,
                requester,
                tool: request.tool,
                real: request.real,
                cwd: canonicalCwd,
                folders,
                estimateKey,
                minimumEstimateBytes,
                firstEstimateBytes,
                estimateBytes: getEstimateBytes({
                  estimateKey,
                  minimumEstimateBytes,
                  firstEstimateBytes,
                }),
                currentMemoryBytes: undefined,
                peakMemoryBytes: undefined,
                peakWithCacheBytes: 0,
                memoryLimitBytes: request.memoryLimitBytes,
                args: [...request.args],
                command: formatBuildCommand(request.tool, request.args, name),
                askedAt,
                log,
                replayBuffer: [],
                replayBufferBytes: 0,
                replayTruncated: false,
                state: "waiting",
                why: "",
                whyKind: "",
                stopReason: undefined,
                startedAt: undefined,
                lastOutputAt: undefined,
                lastWorkedAt: undefined,
                compiled: false,
                endedAt: undefined,
                exitCode: undefined,
                pendingEnv: preparedEnv,
                settings,
                sourceLocation,
                source: undefined,
                resolvedLock: undefined,
                handle: undefined,
                aloneFiber: undefined,
                hangFiber: undefined,
                memoryFiber: undefined,
                callers: new Set([caller]),
                heldNotifiedCallers: new Set(),
              };

              activeBuilds.push(build);
              caller.sendAck(id);
              if (reruns[0] !== undefined) {
                emitNotice(
                  build,
                  `this is a new build, not a return to build ${reruns[0].id}: ${reasons[0]}.`,
                );
              }
              yield* admitLocked();
              notifyChanged();
              return { _tag: "queued", buildId: id } satisfies SubmitOutcome;
            }).pipe(Effect.uninterruptible),
          );
        },
      );

      const detachCaller: BuildQueue["Service"]["detachCaller"] = Effect.fn(
        "BuildQueue.detachCaller",
      )(function* (buildId, caller) {
        yield* gate.withPermit(
          Effect.gen(function* () {
            const build = activeBuilds.find((b) => b.id === buildId);
            if (build === undefined) return;
            if (!build.callers.delete(caller)) return;
            build.heldNotifiedCallers.delete(caller);
            notifyChanged();
            if (build.endedAt !== undefined || build.callers.size > 0) return;
            // A person who ends their command wants the build gone. An agent's command may only have
            // timed out, so its running build finishes and its queued one waits a while for a rerun.
            if (build.requester === OWNER_REQUESTER) {
              yield* stopBuildLocked(build, "stopped: the command that asked for it was ended.");
              return;
            }
            if (build.state !== "waiting") return;

            yield* cancelAloneTimer(build);
            build.aloneFiber = yield* Effect.sleep(Duration.millis(rejoinTimeoutMs)).pipe(
              Effect.andThen(
                gate.withPermit(
                  Effect.gen(function* () {
                    // Clear before stopping so finishBuildLocked's cancelAloneTimer does not self-interrupt.
                    build.aloneFiber = undefined;
                    if (
                      build.endedAt !== undefined ||
                      build.state !== "waiting" ||
                      build.callers.size > 0
                    ) {
                      return;
                    }
                    yield* stopBuildLocked(build, "stopped: nobody asked for it again.");
                  }).pipe(Effect.uninterruptible),
                ),
              ),
              Effect.forkIn(scope),
            );
            yield* admitLocked();
          }).pipe(Effect.uninterruptible),
        );
      });

      const setMode: BuildQueue["Service"]["setMode"] = Effect.fn("BuildQueue.setMode")(
        function* (input) {
          return yield* gate.withPermit(
            Effect.gen(function* () {
              if (closing) {
                return yield* new BuildQueueClosingError({});
              }
              const now = yield* Clock.currentTimeMillis;
              const nextReason =
                input.mode === "paused" || input.mode === "draining"
                  ? normalizeQueueReason(input.reason)
                  : undefined;

              if (input.mode === "off") {
                mode = "off";
                modeReason = undefined;
                modeChangedAt = now;
                drainBuildIds.clear();
                yield* syncMemoryTimerLocked(false);
                const waitingBuilds = activeBuilds.filter(
                  (b) => b.state === "waiting" && b.endedAt === undefined,
                );
                for (const build of waitingBuilds) {
                  for (const caller of build.callers) {
                    caller.sendBypass("");
                  }
                  build.callers.clear();
                  yield* finishBuildLocked(build, 75, "stopped", { readmit: false });
                }
                yield* persistQueueStateLocked();
                notifyChanged();
                return yield* buildSnapshotLocked();
              }

              if (input.mode === "running") {
                mode = "running";
                modeReason = undefined;
                modeChangedAt = now;
                drainBuildIds.clear();
                for (const build of activeBuilds) {
                  if (build.state === "waiting") {
                    build.heldNotifiedCallers.clear();
                  }
                }
                yield* persistQueueStateLocked();
                yield* admitLocked();
                notifyChanged();
                return yield* buildSnapshotLocked();
              }

              if (input.mode === "paused") {
                mode = "paused";
                modeReason = nextReason;
                modeChangedAt = now;
                drainBuildIds.clear();
                yield* persistQueueStateLocked();
                yield* admitLocked();
                notifyChanged();
                return yield* buildSnapshotLocked();
              }

              if (mode !== "draining") {
                // From paused, waiting builds were held on purpose: drain only lets running ones finish.
                const drainsWaiting = mode !== "paused";
                drainBuildIds.clear();
                for (const build of activeBuilds) {
                  if (
                    build.endedAt === undefined &&
                    (build.state === "building" || (drainsWaiting && build.state === "waiting"))
                  ) {
                    drainBuildIds.add(build.id);
                    if (build.state === "waiting") {
                      build.heldNotifiedCallers.clear();
                    }
                  }
                }
              }

              modeReason = nextReason;
              modeChangedAt = now;
              mode = drainBuildIds.size === 0 ? "paused" : "draining";
              yield* persistQueueStateLocked();
              yield* admitLocked();
              notifyChanged();
              return yield* buildSnapshotLocked();
            }).pipe(Effect.uninterruptible),
          );
        },
      );

      const stopBuild: BuildQueue["Service"]["stopBuild"] = Effect.fn("BuildQueue.stopBuild")(
        function* (buildId) {
          return yield* gate.withPermit(
            Effect.gen(function* () {
              if (closing) {
                return yield* new BuildQueueClosingError({});
              }
              const target = activeBuilds.find((b) => b.id === buildId && b.endedAt === undefined);
              if (target !== undefined) {
                yield* stopBuildLocked(target, STOPPED_FROM_BUILDS_PAGE_REASON, {
                  exitCode: 130,
                });
              }
              return yield* buildSnapshotLocked();
            }).pipe(Effect.uninterruptible),
          );
        },
      );

      const readLog: BuildQueue["Service"]["readLog"] = Effect.fn("BuildQueue.readLog")(
        function* (input) {
          const target = yield* gate.withPermit(
            Effect.sync(() => {
              const active = activeBuilds.find((b) => b.id === input.buildId);
              if (active !== undefined) {
                return { logPath: active.log.path, active: active.endedAt === undefined };
              }
              const completed = completedRecords.find((b) => b.id === input.buildId);
              if (completed !== undefined) {
                return { logPath: completed.logPath, active: false };
              }
              return undefined;
            }),
          );
          if (target === undefined) {
            return yield* new BuildLogNotFoundError({ buildId: input.buildId });
          }
          const maxBytes = Math.max(1, Math.min(Math.floor(input.maxBytes), MAX_LOG_READ_BYTES));
          const chunk = yield* logStore.readChunk({
            logPath: target.logPath,
            offset: Math.max(0, Math.floor(input.offset)),
            maxBytes,
          });
          return {
            buildId: input.buildId,
            offset: chunk.offset,
            nextOffset: chunk.nextOffset,
            totalBytes: chunk.totalBytes,
            eof: !target.active && chunk.eof,
            dataBase64: Buffer.from(chunk.data).toString("base64"),
          } satisfies BuildLogReadReply;
        },
      );

      const subscribeChanges: BuildQueue["Service"]["subscribeChanges"] = (listener) => {
        changeListeners.add(listener);
        return () => {
          changeListeners.delete(listener);
        };
      };

      const subscribeIdle: BuildQueue["Service"]["subscribeIdle"] = (listener) => {
        idleListeners.add(listener);
        return () => {
          idleListeners.delete(listener);
        };
      };

      const tryCloseIfIdle: BuildQueue["Service"]["tryCloseIfIdle"] = Effect.fn(
        "BuildQueue.tryCloseIfIdle",
      )(function* (shouldClose) {
        return yield* gate.withPermit(
          Effect.gen(function* () {
            if (closing || !isIdleLocked()) return false;
            if (!(yield* shouldClose)) return false;
            closing = true;
            yield* syncMemoryTimerLocked(false);
            return true;
          }).pipe(Effect.uninterruptible),
        );
      });

      const shutdown: BuildQueue["Service"]["shutdown"] = gate
        .withPermit(
          Effect.gen(function* () {
            closing = true;
            yield* syncMemoryTimerLocked(false);
            const snapshotBuilds = Array.from(activeBuilds);

            // Stop running builds before releasing waiting callers to build directly.
            for (const build of snapshotBuilds) {
              if (build.state !== "building" || build.endedAt !== undefined) continue;
              yield* stopBuildLocked(build, SERVICE_CLOSED_RUNNING_NOTICE, {
                exitCode: 75,
                readmit: false,
              });
            }

            for (const build of snapshotBuilds) {
              if (build.state !== "waiting" || build.endedAt !== undefined) continue;
              for (const caller of build.callers) {
                caller.sendBypass(SERVICE_CLOSING_BYPASS_REASON);
              }
              build.callers.clear();
              yield* finishBuildLocked(build, 75, "stopped", { readmit: false });
            }
          }).pipe(Effect.uninterruptible),
        )
        .pipe(Effect.withSpan("BuildQueue.shutdown"));

      const snapshot = gate
        .withPermit(buildSnapshotLocked())
        .pipe(Effect.withSpan("BuildQueue.snapshot"));

      return BuildQueue.of({
        submit,
        detachCaller,
        setMode,
        stopBuild,
        readLog,
        subscribeChanges,
        subscribeIdle,
        tryCloseIfIdle,
        shutdown,
        snapshot,
      });
    }),
  );
