import {
  readBuildServiceLog,
  sendBuildServiceControl,
  sendBuildServiceStop,
  watchBuildServiceSnapshots,
  type BuildServiceControlError,
  type BuildServiceLogReadError,
  type BuildServiceWatchError,
} from "@t3tools/build-service-client/client";
import { readControlKey } from "@t3tools/build-service-client/control-key";
import { isWindowsNamedPipe, resolveRuntimePaths } from "@t3tools/build-service-client/paths";
import {
  MAX_LOG_READ_BYTES,
  type BuildLogReadReply,
  type BuildRecord,
  type BuildServiceSnapshot,
} from "@t3tools/build-service-client/protocol";
import {
  BUILD_LOG_TAIL_BYTES,
  BuildsControlError,
  BuildsLogError,
  type BuildItem,
  type BuildLogChunk,
  type BuildQueueMode,
  type BuildsMemoryInfo,
  type BuildsPageDelta,
  type BuildsPageEvent,
  type BuildsPageSnapshot,
  type BuildsSetModeInput,
  type BuildsStopInput,
  type BuildsSubscribeLogInput,
  type BuildsSummary,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const DEFAULT_RECONNECT_INITIAL_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 5_000;
const DEFAULT_NOT_INSTALLED_RETRY_MS = 5_000;

export interface BuildServiceClientConfig {
  readonly reconnectInitialMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly notInstalledRetryMs?: number | undefined;
}

export class BuildServiceClient extends Context.Service<
  BuildServiceClient,
  {
    readonly detectState: Effect.Effect<"not-installed" | "present">;
    readonly watchSnapshots: Stream.Stream<BuildServiceSnapshot, BuildServiceWatchError>;
    readonly readLog: (input: {
      readonly buildId: number;
      readonly offset: number;
      readonly maxBytes: number;
    }) => Effect.Effect<BuildLogReadReply, BuildServiceLogReadError>;
    readonly stopBuild: (
      buildId: number,
    ) => Effect.Effect<BuildServiceSnapshot, BuildsControlError>;
    readonly setQueueMode: (input: {
      readonly mode: BuildQueueMode;
      readonly reason?: string | undefined;
    }) => Effect.Effect<BuildServiceSnapshot, BuildsControlError>;
  }
>()("t3/builds/BuildService/BuildServiceClient") {}

export class BuildService extends Context.Service<
  BuildService,
  {
    readonly subscribeSummary: Stream.Stream<BuildsSummary>;
    readonly subscribePage: Stream.Stream<BuildsPageEvent>;
    readonly subscribeLog: (
      input: BuildsSubscribeLogInput,
    ) => Stream.Stream<BuildLogChunk, BuildsLogError>;
    readonly stopBuild: (input: BuildsStopInput) => Effect.Effect<void, BuildsControlError>;
    readonly setQueueMode: (input: BuildsSetModeInput) => Effect.Effect<void, BuildsControlError>;
  }
>()("t3/builds/BuildService") {}

const recordToBuildItem = (record: BuildRecord): BuildItem => ({
  id: record.id,
  requester: record.requester,
  tool: record.tool,
  cwd: record.cwd,
  command: record.command,
  state: record.state,
  why: record.why,
  askedAt: record.askedAt,
  ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
  ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
  ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
  ...(record.estimateBytes !== undefined
    ? { estimateBytes: Math.max(0, record.estimateBytes) }
    : {}),
  ...(record.currentMemoryBytes !== undefined
    ? { currentMemoryBytes: Math.max(0, record.currentMemoryBytes) }
    : {}),
  ...(record.peakMemoryBytes !== undefined
    ? { peakMemoryBytes: Math.max(0, record.peakMemoryBytes) }
    : {}),
  logBytes: Math.max(0, record.logBytes ?? 0),
  ...(record.callerCount !== undefined ? { callerCount: Math.max(0, record.callerCount) } : {}),
});

const unavailableBuildsPage = (state: "not-installed" | "not-running"): BuildsPageSnapshot => ({
  type: "snapshot",
  state,
  mode: null,
  reason: null,
  changedAt: null,
  drainRemaining: 0,
  modeSaved: true,
  maxConcurrent: 0,
  memory: null,
  builds: [],
});

export const snapshotToBuildsPage = (snapshot: BuildServiceSnapshot): BuildsPageSnapshot => {
  const builds = snapshot.builds.map(recordToBuildItem);
  let buildsBytes = 0;
  for (const build of builds) {
    if (build.state === "building" && build.currentMemoryBytes !== undefined) {
      buildsBytes += build.currentMemoryBytes;
    }
  }
  const memory: BuildsMemoryInfo = {
    ...(snapshot.totalMemoryBytes !== undefined
      ? { totalBytes: Math.max(0, snapshot.totalMemoryBytes) }
      : {}),
    ...(snapshot.availableMemoryBytes !== undefined
      ? { availableBytes: Math.max(0, snapshot.availableMemoryBytes) }
      : {}),
    ...(snapshot.freeForBuildsBytes !== undefined
      ? { freeForBuildsBytes: Math.max(0, snapshot.freeForBuildsBytes) }
      : {}),
    ...(snapshot.keepFreeBytes !== undefined
      ? { keepFreeBytes: Math.max(0, snapshot.keepFreeBytes) }
      : {}),
    buildsBytes,
  };
  return {
    type: "snapshot",
    state: "ok",
    mode: snapshot.mode,
    reason: snapshot.reason ?? null,
    changedAt: snapshot.changedAt ?? null,
    drainRemaining: Math.max(0, snapshot.drainRemaining),
    modeSaved: snapshot.modeSaved,
    maxConcurrent: Math.max(0, snapshot.maxConcurrent),
    memory,
    builds,
  };
};

const summaryFromPage = (page: BuildsPageSnapshot): BuildsSummary => {
  if (page.state !== "ok") {
    return {
      state: page.state,
      mode: null,
      waitingCount: 0,
      runningCount: 0,
    };
  }
  let runningCount = 0;
  let waitingCount = 0;
  for (const build of page.builds) {
    if (build.state === "building") runningCount += 1;
    else if (build.state === "waiting") waitingCount += 1;
  }
  return {
    state: "ok",
    mode: page.mode,
    waitingCount,
    runningCount,
  };
};

const summariesEqual = (a: BuildsSummary, b: BuildsSummary): boolean =>
  a.state === b.state &&
  a.mode === b.mode &&
  a.waitingCount === b.waitingCount &&
  a.runningCount === b.runningCount;

const memoryEqual = (a: BuildsMemoryInfo | null, b: BuildsMemoryInfo | null): boolean => {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.totalBytes === b.totalBytes &&
    a.availableBytes === b.availableBytes &&
    a.freeForBuildsBytes === b.freeForBuildsBytes &&
    a.keepFreeBytes === b.keepFreeBytes &&
    a.buildsBytes === b.buildsBytes
  );
};

const buildItemsEqual = (a: BuildItem, b: BuildItem): boolean =>
  a.id === b.id &&
  a.requester === b.requester &&
  a.tool === b.tool &&
  a.cwd === b.cwd &&
  a.command === b.command &&
  a.state === b.state &&
  a.why === b.why &&
  a.askedAt === b.askedAt &&
  a.startedAt === b.startedAt &&
  a.endedAt === b.endedAt &&
  a.exitCode === b.exitCode &&
  a.estimateBytes === b.estimateBytes &&
  a.currentMemoryBytes === b.currentMemoryBytes &&
  a.peakMemoryBytes === b.peakMemoryBytes &&
  a.logBytes === b.logBytes &&
  a.callerCount === b.callerCount;

export const diffBuildsPage = (
  prev: BuildsPageSnapshot,
  next: BuildsPageSnapshot,
): BuildsPageDelta | null => {
  const prevById = new Map<number, BuildItem>();
  for (const item of prev.builds) {
    prevById.set(item.id, item);
  }
  const nextById = new Map<number, BuildItem>();
  const upsertedBuilds: Array<BuildItem> = [];
  for (const item of next.builds) {
    nextById.set(item.id, item);
    const old = prevById.get(item.id);
    if (old === undefined || !buildItemsEqual(old, item)) {
      upsertedBuilds.push(item);
    }
  }
  const removedBuildIds: Array<number> = [];
  for (const item of prev.builds) {
    if (!nextById.has(item.id)) {
      removedBuildIds.push(item.id);
    }
  }

  const stateChanged = prev.state !== next.state;
  const modeChanged = prev.mode !== next.mode;
  const reasonChanged = prev.reason !== next.reason;
  const changedAtChanged = prev.changedAt !== next.changedAt;
  const drainChanged = prev.drainRemaining !== next.drainRemaining;
  const savedChanged = prev.modeSaved !== next.modeSaved;
  const maxConcurrentChanged = prev.maxConcurrent !== next.maxConcurrent;
  const memoryChanged = !memoryEqual(prev.memory, next.memory);

  if (
    !stateChanged &&
    !modeChanged &&
    !reasonChanged &&
    !changedAtChanged &&
    !drainChanged &&
    !savedChanged &&
    !maxConcurrentChanged &&
    !memoryChanged &&
    upsertedBuilds.length === 0 &&
    removedBuildIds.length === 0
  ) {
    return null;
  }

  return {
    type: "delta",
    ...(stateChanged ? { state: next.state } : {}),
    ...(modeChanged ? { mode: next.mode } : {}),
    ...(reasonChanged ? { reason: next.reason } : {}),
    ...(changedAtChanged ? { changedAt: next.changedAt } : {}),
    ...(drainChanged ? { drainRemaining: next.drainRemaining } : {}),
    ...(savedChanged ? { modeSaved: next.modeSaved } : {}),
    ...(maxConcurrentChanged ? { maxConcurrent: next.maxConcurrent } : {}),
    ...(memoryChanged ? { memory: next.memory } : {}),
    ...(upsertedBuilds.length > 0 ? { upsertedBuilds } : {}),
    ...(removedBuildIds.length > 0 ? { removedBuildIds } : {}),
  };
};

const mapControlError = (error: BuildServiceControlError): BuildsControlError => {
  switch (error.reason) {
    case "connect":
      return new BuildsControlError({ reason: "not-running", cause: error });
    case "unauthorized":
      return new BuildsControlError({ reason: "unauthorized", cause: error });
    case "closing":
      return new BuildsControlError({ reason: "closing", cause: error });
    case "protocol":
    case "decode":
    case "server-error":
      return new BuildsControlError({ reason: "failed", cause: error });
  }
};

/**
 * Advances a mid-file slice to the byte after its first newline so the first visible line is whole,
 * or to the next UTF-8 character boundary when no newline follows inside the slice.
 */
const alignMidLogStart = (
  bytes: Uint8Array,
  eof: boolean,
): { readonly skip: number; readonly aligned: Uint8Array } => {
  const newlineIndex = bytes.indexOf(0x0a);
  if (newlineIndex >= 0 && (newlineIndex + 1 < bytes.length || !eof)) {
    const skip = newlineIndex + 1;
    return { skip, aligned: bytes.subarray(skip) };
  }
  let skip = 0;
  while (skip < bytes.length && (bytes[skip]! & 0xc0) === 0x80) {
    skip += 1;
  }
  return { skip, aligned: bytes.subarray(skip) };
};

const mapLogReadError = (buildId: number, error: BuildServiceLogReadError): BuildsLogError => {
  switch (error.reason) {
    case "connect":
      return new BuildsLogError({ buildId, reason: "not-running", cause: error });
    case "not-found":
      return new BuildsLogError({ buildId, reason: "not-found", cause: error });
    case "protocol":
    case "decode":
    case "server-error":
      return new BuildsLogError({ buildId, reason: "failed", cause: error });
  }
};

const makeLiveClient = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const isSupported = platform === "linux" || platform === "win32";
  const paths = yield* resolveRuntimePaths().pipe(
    Effect.provideService(Path.Path, path),
    Effect.orDie,
  );

  const detectState: BuildServiceClient["Service"]["detectState"] = Effect.gen(function* () {
    if (!isSupported) return "not-installed" as const;
    if (!isWindowsNamedPipe(paths.socketPath)) {
      const socketExists = yield* fs
        .exists(paths.socketPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (socketExists) return "present" as const;
    }
    const stateDirExists = yield* fs.exists(paths.stateDir).pipe(Effect.orElseSucceed(() => false));
    return stateDirExists ? ("present" as const) : ("not-installed" as const);
  }).pipe(Effect.withSpan("BuildServiceClient.detectState"));

  const watchSnapshots: BuildServiceClient["Service"]["watchSnapshots"] =
    watchBuildServiceSnapshots(paths.socketPath);

  const readLog: BuildServiceClient["Service"]["readLog"] = Effect.fn("BuildServiceClient.readLog")(
    function* (input) {
      return yield* readBuildServiceLog({
        socketPath: paths.socketPath,
        buildId: input.buildId,
        offset: input.offset,
        maxBytes: input.maxBytes,
      });
    },
  );

  const readKeyOrControlError = Effect.fn("BuildServiceClient.readControlKey")(function* (
    controlKeyPath: string,
  ) {
    return yield* readControlKey(controlKeyPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError((cause) => new BuildsControlError({ reason: "unauthorized", cause })),
    );
  });

  const stopBuild: BuildServiceClient["Service"]["stopBuild"] = Effect.fn(
    "BuildServiceClient.stopBuild",
  )(function* (buildId) {
    const presence = yield* detectState;
    if (presence === "not-installed") {
      return yield* new BuildsControlError({ reason: "not-installed" });
    }
    const key = yield* readKeyOrControlError(paths.controlKeyPath);
    return yield* sendBuildServiceStop({
      socketPath: paths.socketPath,
      key,
      buildId,
    }).pipe(Effect.mapError(mapControlError));
  });

  const setQueueMode: BuildServiceClient["Service"]["setQueueMode"] = Effect.fn(
    "BuildServiceClient.setQueueMode",
  )(function* (input) {
    const presence = yield* detectState;
    if (presence === "not-installed") {
      return yield* new BuildsControlError({ reason: "not-installed" });
    }
    const key = yield* readKeyOrControlError(paths.controlKeyPath);
    return yield* sendBuildServiceControl({
      socketPath: paths.socketPath,
      key,
      mode: input.mode,
      reason: input.reason,
    }).pipe(Effect.mapError(mapControlError));
  });

  return BuildServiceClient.of({
    detectState,
    watchSnapshots,
    readLog,
    stopBuild,
    setQueueMode,
  });
});

const layerClientLive = Layer.effect(BuildServiceClient, makeLiveClient);

interface WatchHubState {
  readonly retainCount: number;
  readonly scope: Option.Option<Scope.Closeable>;
  readonly ready: Option.Option<Deferred.Deferred<void>>;
}

export const make = Effect.fn("BuildService.make")(function* (
  config: BuildServiceClientConfig = {},
) {
  const client = yield* BuildServiceClient;
  const reconnectInitialMs = Math.max(1, config.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS);
  const reconnectMaxMs = Math.max(
    reconnectInitialMs,
    config.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
  );
  const notInstalledRetryMs = Math.max(
    1,
    config.notInstalledRetryMs ?? DEFAULT_NOT_INSTALLED_RETRY_MS,
  );

  const currentPage = yield* Ref.make<BuildsPageSnapshot>(unavailableBuildsPage("not-installed"));
  const changes = yield* PubSub.unbounded<BuildsPageSnapshot>();
  const retainMutex = yield* Semaphore.make(1);
  const hubState = yield* Ref.make<WatchHubState>({
    retainCount: 0,
    scope: Option.none(),
    ready: Option.none(),
  });

  const publishPage = Effect.fnUntraced(function* (next: BuildsPageSnapshot) {
    yield* Ref.set(currentPage, next);
    yield* PubSub.publish(changes, next);
  });

  const runWatchLoop = Effect.fn("BuildService.runWatchLoop")(function* (
    ready: Deferred.Deferred<void>,
  ) {
    let backoffMs = reconnectInitialMs;
    while (true) {
      const presence = yield* client.detectState;
      if (presence === "not-installed") {
        yield* publishPage(unavailableBuildsPage("not-installed"));
        yield* Deferred.succeed(ready, undefined);
        yield* Effect.sleep(Duration.millis(notInstalledRetryMs));
        continue;
      }

      let receivedAny = false;
      yield* client.watchSnapshots.pipe(
        Stream.runForEach((snapshot) =>
          Effect.gen(function* () {
            receivedAny = true;
            backoffMs = reconnectInitialMs;
            yield* publishPage(snapshotToBuildsPage(snapshot));
            yield* Deferred.succeed(ready, undefined);
          }),
        ),
        Effect.ignore,
      );

      const postPresence = yield* client.detectState;
      const fallbackState = postPresence === "not-installed" ? "not-installed" : "not-running";
      yield* publishPage(unavailableBuildsPage(fallbackState));
      yield* Deferred.succeed(ready, undefined);

      const waitMs =
        fallbackState === "not-installed"
          ? notInstalledRetryMs
          : receivedAny
            ? reconnectInitialMs
            : backoffMs;
      if (fallbackState === "not-running") {
        backoffMs = Math.min(reconnectMaxMs, backoffMs * 2);
      }
      yield* Effect.sleep(Duration.millis(waitMs));
    }
  });

  const retain = retainMutex.withPermit(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* Ref.get(hubState);
        if (current.retainCount > 0 && Option.isSome(current.ready)) {
          yield* Ref.set(hubState, {
            ...current,
            retainCount: current.retainCount + 1,
          });
          return current.ready.value;
        }
        const scope = yield* Scope.make();
        const ready = yield* Deferred.make<void>();
        yield* runWatchLoop(ready).pipe(Effect.forkIn(scope));
        yield* Ref.set(hubState, {
          retainCount: 1,
          scope: Option.some(scope),
          ready: Option.some(ready),
        });
        return ready;
      }),
    ),
  );

  const release = retainMutex.withPermit(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* Ref.get(hubState);
        if (current.retainCount <= 1) {
          yield* Ref.set(hubState, {
            retainCount: 0,
            scope: Option.none(),
            ready: Option.none(),
          });
          if (Option.isSome(current.scope)) {
            yield* Scope.close(current.scope.value, Exit.void).pipe(Effect.ignore);
          }
          return;
        }
        yield* Ref.set(hubState, {
          ...current,
          retainCount: current.retainCount - 1,
        });
      }),
    ),
  );

  const subscribeSummary: BuildService["Service"]["subscribeSummary"] = Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Effect.acquireRelease(retain, () => release);
      const subscription = yield* PubSub.subscribe(changes);
      yield* Deferred.await(ready);
      const initial = summaryFromPage(yield* Ref.get(currentPage));
      let lastSent = initial;
      const updates = Stream.fromSubscription(subscription).pipe(
        Stream.map(summaryFromPage),
        Stream.filter((next) => {
          if (summariesEqual(lastSent, next)) return false;
          lastSent = next;
          return true;
        }),
      );
      return Stream.concat(Stream.make(initial), updates);
    }),
  );

  const subscribePage: BuildService["Service"]["subscribePage"] = Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Effect.acquireRelease(retain, () => release);
      const subscription = yield* PubSub.subscribe(changes);
      yield* Deferred.await(ready);
      const initial = yield* Ref.get(currentPage);
      let lastSent = initial;
      const deltas = Stream.fromSubscription(subscription).pipe(
        Stream.map((next) => {
          const delta = diffBuildsPage(lastSent, next);
          lastSent = next;
          return delta;
        }),
        Stream.filter((delta): delta is BuildsPageDelta => delta !== null),
      );
      return Stream.concat(Stream.make(initial as BuildsPageEvent), deltas);
    }),
  );

  const subscribeLog: BuildService["Service"]["subscribeLog"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Effect.acquireRelease(retain, () => release);
        const subscription = yield* PubSub.subscribe(changes);
        const outQueue = yield* Queue.bounded<BuildLogChunk, BuildsLogError | Cause.Done>(16);

        yield* Effect.gen(function* () {
          yield* Deferred.await(ready);
          const initialPage = yield* Ref.get(currentPage);
          if (initialPage.state !== "ok") {
            yield* Queue.failCause(
              outQueue,
              Cause.fail(
                new BuildsLogError({
                  buildId: input.buildId,
                  reason: initialPage.state,
                }),
              ),
            );
            return;
          }

          const explicitStart = input.fromOffset !== undefined;
          const initialBuild = initialPage.builds.find(
            (candidate) => candidate.id === input.buildId,
          );
          let cursor = explicitStart
            ? Math.max(0, input.fromOffset)
            : Math.max(0, (initialBuild?.logBytes ?? 0) - BUILD_LOG_TAIL_BYTES);
          let alignTailStart = !explicitStart && cursor > 0;
          let emittedAny = false;
          const decoder = new TextDecoder("utf-8", { fatal: false });

          const drainAvailable = Effect.fnUntraced(function* () {
            while (true) {
              const reply = yield* client
                .readLog({
                  buildId: input.buildId,
                  offset: cursor,
                  maxBytes: MAX_LOG_READ_BYTES,
                })
                .pipe(Effect.mapError((error) => mapLogReadError(input.buildId, error)));

              // If snapshot logBytes lagged (or the build wasn't listed yet) and the file is larger
              // than the tail window, jump to the tail before emitting anything to the client.
              if (
                !explicitStart &&
                !emittedAny &&
                cursor === 0 &&
                reply.totalBytes > BUILD_LOG_TAIL_BYTES
              ) {
                cursor = reply.totalBytes - BUILD_LOG_TAIL_BYTES;
                alignTailStart = true;
                continue;
              }

              let rawBytes: Uint8Array = Buffer.from(reply.dataBase64, "base64");
              let chunkOffset = Math.max(0, reply.offset);
              const advanced = reply.nextOffset > cursor;
              cursor = reply.nextOffset;

              if (alignTailStart && (rawBytes.length > 0 || reply.eof)) {
                alignTailStart = false;
                const aligned = alignMidLogStart(rawBytes, reply.eof);
                rawBytes = aligned.aligned;
                chunkOffset = Math.max(0, reply.offset + aligned.skip);
                if (rawBytes.length === 0 && !reply.eof && reply.nextOffset < reply.totalBytes) {
                  continue;
                }
              }

              const text = decoder.decode(rawBytes, { stream: !reply.eof });
              if (advanced || reply.eof || !emittedAny) {
                emittedAny = true;
                yield* Queue.offer(outQueue, {
                  buildId: input.buildId,
                  offset: chunkOffset,
                  nextOffset: Math.max(0, reply.nextOffset),
                  totalBytes: Math.max(0, reply.totalBytes),
                  text,
                  eof: reply.eof,
                });
              }
              if (reply.eof) {
                return true;
              }
              if (!advanced || reply.nextOffset >= reply.totalBytes) {
                return false;
              }
            }
          });

          let done = yield* drainAvailable();
          while (!done) {
            const nextPage = yield* PubSub.take(subscription);
            if (nextPage.state !== "ok") {
              yield* Queue.failCause(
                outQueue,
                Cause.fail(
                  new BuildsLogError({
                    buildId: input.buildId,
                    reason: nextPage.state,
                  }),
                ),
              );
              return;
            }
            const build = nextPage.builds.find((candidate) => candidate.id === input.buildId);
            if (build === undefined) {
              yield* drainAvailable();
              yield* Queue.end(outQueue);
              return;
            }
            const finished = build.state !== "building" && build.state !== "waiting";
            if (build.logBytes > cursor || finished) {
              done = yield* drainAvailable();
            }
          }

          yield* Queue.end(outQueue);
        }).pipe(
          Effect.catch((error) => Queue.failCause(outQueue, Cause.fail(error))),
          Effect.forkScoped,
        );

        return Stream.fromQueue(outQueue);
      }),
    );

  const stopBuild: BuildService["Service"]["stopBuild"] = Effect.fn("BuildService.stopBuild")(
    function* (input) {
      const snapshot = yield* client.stopBuild(input.buildId);
      yield* publishPage(snapshotToBuildsPage(snapshot));
    },
  );

  const setQueueMode: BuildService["Service"]["setQueueMode"] = Effect.fn(
    "BuildService.setQueueMode",
  )(function* (input) {
    const snapshot = yield* client.setQueueMode({
      mode: input.mode,
      reason: input.reason,
    });
    yield* publishPage(snapshotToBuildsPage(snapshot));
  });

  return BuildService.of({
    subscribeSummary,
    subscribePage,
    subscribeLog,
    stopBuild,
    setQueueMode,
  });
});

export const layer = Layer.effect(BuildService, make()).pipe(Layer.provide(layerClientLive));
