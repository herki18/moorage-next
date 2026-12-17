import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  extractRequester,
  findProjectRoot,
  formatBuildCommand,
  prepareBuildEnv,
} from "./BuildEnv.ts";
import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import {
  splitOutputChunks,
  type BuildHistoryEntry,
  type BuildRecord,
  type BuildRunRequest,
  type BuildServiceSnapshot,
  type BuildState,
  type BuildTool,
  type QueueMode,
} from "./Protocol.ts";

export const DEFAULT_MAX_CONCURRENT = 1;
export const DEFAULT_REJOIN_TIMEOUT_MS = 600_000;

// Bounded below SocketServer's 4 MiB caller buffer so a full replay + framing never disconnects a rejoining caller.
const MAX_REPLAY_BUFFER_BYTES = 2 * 1024 * 1024;
const ALONE_WAITING_REASON = "waiting for caller to rejoin";

export interface BuildQueueConfig {
  readonly maxConcurrent?: number | undefined;
  readonly rejoinTimeoutMs?: number | undefined;
  readonly maxInMemoryHistory?: number | undefined;
}

export interface BuildCaller {
  readonly id: string;
  readonly sendAck: (buildId: number) => void;
  readonly sendOutput: (stream: "o" | "e", data: Uint8Array) => void;
  readonly sendExit: (exitCode: number) => void;
  readonly isClosed: () => boolean;
}

export type SubmitOutcome =
  | { readonly _tag: "queued"; readonly buildId: number }
  | { readonly _tag: "joined"; readonly buildId: number };

interface ReplayChunk {
  readonly stream: "o" | "e";
  readonly data: Uint8Array;
}

interface ActiveBuild {
  readonly id: number;
  readonly requester: string;
  readonly tool: BuildTool;
  readonly real: string;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly args: ReadonlyArray<string>;
  readonly command: string;
  readonly askedAt: number;
  readonly log: BuildLogStore.BuildLogWriter;
  readonly replayBuffer: Array<ReplayChunk>;
  replayBufferBytes: number;
  replayTruncated: boolean;
  state: BuildState;
  why: string;
  startedAt: number | undefined;
  endedAt: number | undefined;
  exitCode: number | undefined;
  pendingEnv: Record<string, string> | undefined;
  handle: BuildIsolation.IsolatedBuildHandle | undefined;
  aloneFiber: Fiber.Fiber<void, never> | undefined;
  readonly callers: Set<BuildCaller>;
}

export class BuildQueue extends Context.Service<
  BuildQueue,
  {
    readonly submit: (
      request: BuildRunRequest,
      caller: BuildCaller,
    ) => Effect.Effect<SubmitOutcome, BuildLogStore.BuildLogOpenError>;
    readonly detachCaller: (buildId: number, caller: BuildCaller) => Effect.Effect<void>;
    readonly stopAll: (reason: string) => Effect.Effect<void>;
    readonly snapshot: Effect.Effect<BuildServiceSnapshot>;
  }
>()("@t3tools/build-service/BuildQueue") {}

const argsEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const toBuildRecord = (build: ActiveBuild): BuildRecord => ({
  id: build.id,
  requester: build.requester,
  tool: build.tool,
  cwd: build.cwd,
  args: build.args,
  command: build.command,
  state: build.state,
  why: build.why,
  askedAt: build.askedAt,
  ...(build.startedAt !== undefined ? { startedAt: build.startedAt } : {}),
  ...(build.endedAt !== undefined ? { endedAt: build.endedAt } : {}),
  ...(build.exitCode !== undefined ? { exitCode: build.exitCode } : {}),
  logPath: build.log.path,
});

const historyEntryToBuildRecord = (entry: BuildHistoryEntry): BuildRecord => ({
  id: entry.id,
  requester: entry.requester,
  tool: entry.tool,
  cwd: entry.cwd,
  args: entry.args,
  command: entry.command,
  state: entry.state,
  why: "",
  askedAt: entry.askedAt,
  ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
  endedAt: entry.endedAt,
  exitCode: entry.exitCode,
  logPath: entry.logPath,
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
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scope = yield* Scope.Scope;

      const maxConcurrent = Math.max(1, config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
      const rejoinTimeoutMs = Math.max(1, config.rejoinTimeoutMs ?? DEFAULT_REJOIN_TIMEOUT_MS);
      const mode: QueueMode = "active";
      const maxInMemoryHistory = Math.max(
        1,
        config.maxInMemoryHistory ?? BuildHistoryStore.DEFAULT_MAX_IN_MEMORY_HISTORY,
      );

      const loaded = yield* historyStore.load;
      let nextId = loaded.nextId;
      const completedRecords: Array<BuildRecord> = loaded.entries.map(historyEntryToBuildRecord);
      const activeBuilds: Array<ActiveBuild> = [];
      const gate = yield* Semaphore.make(1);

      const emitChunk = (build: ActiveBuild, stream: "o" | "e", data: Uint8Array) => {
        if (data.length === 0) return;
        build.log.write(data);
        for (const piece of splitOutputChunks(data)) {
          appendReplayChunk(build, stream, piece);
          for (const caller of build.callers) {
            caller.sendOutput(stream, piece);
          }
        }
      };

      const emitNotice = (build: ActiveBuild, text: string) => {
        emitChunk(build, "e", Buffer.from(`[builds] ${text}\n`, "utf8"));
      };

      const emitCallerNotice = (build: ActiveBuild, caller: BuildCaller, text: string) => {
        const bytes = Buffer.from(`[builds] ${text}\n`, "utf8");
        build.log.write(bytes);
        caller.sendOutput("e", bytes);
      };

      // Helper shared under BuildQueue operations' spans.
      const cancelAloneTimer = Effect.fnUntraced(function* (build: ActiveBuild) {
        const fiber = build.aloneFiber;
        if (fiber === undefined) return;
        build.aloneFiber = undefined;
        yield* Fiber.interrupt(fiber);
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
        options?: { readonly readmit?: boolean },
      ): Effect.fn.Return<void> {
        if (build.endedAt !== undefined) return;

        const endedAt = yield* Clock.currentTimeMillis;
        build.endedAt = endedAt;
        build.exitCode = exitCode;
        build.why = "";
        build.pendingEnv = undefined;
        build.replayBuffer.length = 0;
        build.replayBufferBytes = 0;
        const finalState: "passed" | "failed" | "stopped" =
          forcedState ?? (exitCode === 0 ? "passed" : "failed");
        build.state = finalState;

        yield* cancelAloneTimer(build);

        const handle = build.handle;
        build.handle = undefined;
        if (handle !== undefined) {
          yield* handle.terminate;
        }

        yield* build.log.close;

        const entry: BuildHistoryEntry = {
          id: build.id,
          requester: build.requester,
          tool: build.tool,
          cwd: build.cwd,
          args: build.args,
          command: build.command,
          state: finalState,
          askedAt: build.askedAt,
          ...(build.startedAt !== undefined ? { startedAt: build.startedAt } : {}),
          endedAt,
          exitCode,
          logPath: build.log.path,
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

        if (options?.readmit !== false) {
          yield* admitLocked();
        }

        for (const caller of build.callers) {
          caller.sendExit(exitCode);
        }
        build.callers.clear();
      });

      const startBuildLocked = Effect.fn("BuildQueue.startBuild")(function* (
        build: ActiveBuild,
      ): Effect.fn.Return<void> {
        const now = yield* Clock.currentTimeMillis;
        const hadWaited = build.why.length > 0;
        build.state = "building";
        build.why = "";
        build.startedAt = now;
        yield* cancelAloneTimer(build);

        // Drop env from the build record immediately before spawning so neither running nor finished builds retain it.
        const spawnEnv = build.pendingEnv ?? {};
        build.pendingEnv = undefined;

        const waitedSeconds = Math.max(0, Math.round((now - build.askedAt) / 1000));
        if (hadWaited || waitedSeconds >= 1) {
          emitNotice(build, `started after waiting ${waitedSeconds} s.`);
        }

        const spawned = yield* isolation
          .spawn({
            buildId: build.id,
            real: build.real,
            cwd: build.cwd,
            args: build.args,
            env: spawnEnv,
            onOutput: (stream, data) => {
              emitChunk(build, stream, data);
            },
          })
          .pipe(
            Effect.map((handle) => ({ ok: true as const, handle })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );

        if (!spawned.ok) {
          emitNotice(build, `could not start ${build.tool}.`);
          yield* finishBuildLocked(build, 127, undefined, { readmit: false });
          return;
        }

        build.handle = spawned.handle;

        yield* spawned.handle.waitExit.pipe(
          Effect.flatMap((exitCode) =>
            gate.withPermit(finishBuildLocked(build, exitCode)).pipe(Effect.uninterruptible),
          ),
          Effect.forkIn(scope),
        );
      });

      const admitLocked = Effect.fn("BuildQueue.admit")(function* (): Effect.fn.Return<void> {
        const waiting = activeBuilds.filter((b) => b.state === "waiting");
        let blockedByConcurrency = false;

        for (const build of waiting) {
          if (build.state !== "waiting") continue;

          // An abandoned waiting build keeps its queue slot for rejoin but lets active callers pass ahead.
          if (![...build.callers].some((c) => !c.isClosed())) {
            build.why = ALONE_WAITING_REASON;
            continue;
          }

          const running = activeBuilds.filter((b) => b.state === "building");
          const sameProject = running.find((other) => other.projectRoot === build.projectRoot);
          let why = "";
          if (sameProject !== undefined) {
            why = `build ${sameProject.id} is still running in this project`;
          } else if (blockedByConcurrency) {
            why = "an older build goes first";
          } else if (running.length >= maxConcurrent) {
            why = `${maxConcurrent} ${maxConcurrent === 1 ? "build is" : "builds are"} already running`;
          }

          if (why === "") {
            yield* startBuildLocked(build);
            continue;
          }

          if (sameProject === undefined) {
            blockedByConcurrency = true;
          }
          if (build.why !== why) {
            if (build.why.slice(0, 12) !== why.slice(0, 12)) {
              emitNotice(build, `waiting: ${why}.`);
            }
            build.why = why;
          }
        }
      });

      const stopBuildLocked = Effect.fn("BuildQueue.stopBuildLocked")(function* (
        build: ActiveBuild,
        reason: string,
        options?: { readonly readmit?: boolean },
      ) {
        if (build.endedAt !== undefined) return;
        emitNotice(build, reason);
        yield* finishBuildLocked(build, 130, "stopped", options);
      });

      const submit: BuildQueue["Service"]["submit"] = Effect.fn("BuildQueue.submit")(
        function* (request, caller) {
          const canonicalCwd = yield* fs
            .realPath(request.cwd)
            .pipe(Effect.orElseSucceed(() => path.resolve(request.cwd)));
          const projectRoot = yield* findProjectRoot({
            fs,
            path,
            tool: request.tool,
            canonicalCwd,
          });
          const requester = extractRequester(request.env);
          const preparedEnv = prepareBuildEnv(request.env);

          return yield* gate.withPermit(
            Effect.gen(function* () {
              const existing = activeBuilds.find(
                (b) =>
                  b.endedAt === undefined &&
                  (b.state === "waiting" || b.state === "building") &&
                  b.tool === request.tool &&
                  b.cwd === canonicalCwd &&
                  b.requester === requester &&
                  argsEqual(b.args, request.args),
              );

              if (existing !== undefined) {
                yield* cancelAloneTimer(existing);
                caller.sendAck(existing.id);
                if (existing.state === "waiting") {
                  existing.callers.add(caller);
                  const reason =
                    existing.why.length > 0 && existing.why !== ALONE_WAITING_REASON
                      ? `; waiting: ${existing.why}`
                      : "";
                  emitCallerNotice(
                    existing,
                    caller,
                    `back in the queue at your old place${reason}.`,
                  );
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
                }
                return { _tag: "joined", buildId: existing.id } satisfies SubmitOutcome;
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
                projectRoot,
                args: [...request.args],
                command: formatBuildCommand(request.tool, request.args),
                askedAt,
                log,
                replayBuffer: [],
                replayBufferBytes: 0,
                replayTruncated: false,
                state: "waiting",
                why: "",
                startedAt: undefined,
                endedAt: undefined,
                exitCode: undefined,
                pendingEnv: preparedEnv,
                handle: undefined,
                aloneFiber: undefined,
                callers: new Set([caller]),
              };

              activeBuilds.push(build);
              caller.sendAck(id);
              yield* admitLocked();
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
            if (build.endedAt !== undefined || build.callers.size > 0) return;
            // Only queued builds expire when abandoned; running builds finish so callers can rejoin.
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
          }).pipe(Effect.uninterruptible),
        );
      });

      const stopAll: BuildQueue["Service"]["stopAll"] = Effect.fn("BuildQueue.stopAll")(
        function* (reason) {
          yield* gate.withPermit(
            Effect.gen(function* () {
              const snapshotBuilds = Array.from(activeBuilds);
              for (const build of snapshotBuilds) {
                yield* stopBuildLocked(build, reason, { readmit: false });
              }
            }).pipe(Effect.uninterruptible),
          );
        },
      );

      const snapshot = gate
        .withPermit(
          Effect.sync((): BuildServiceSnapshot => ({
            version: 1,
            mode,
            maxConcurrent,
            builds: [...completedRecords, ...activeBuilds.map(toBuildRecord)],
          })),
        )
        .pipe(Effect.withSpan("BuildQueue.snapshot"));

      return BuildQueue.of({
        submit,
        detachCaller,
        stopAll,
        snapshot,
      });
    }),
  );
