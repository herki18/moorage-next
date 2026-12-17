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

import { extractRequester, formatBuildCommand, prepareBuildEnv } from "./BuildEnv.ts";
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

export interface BuildQueueConfig {
  readonly maxConcurrent?: number | undefined;
  readonly rejoinTimeoutMs?: number | undefined;
  readonly mode?: QueueMode | undefined;
  readonly maxInMemoryHistory?: number | undefined;
}

export interface BuildCaller {
  readonly id: string;
  readonly sendOutput: (stream: "o" | "e", data: Uint8Array) => void;
  readonly sendExit: (exitCode: number) => void;
  readonly sendBypass: (reason: string) => void;
}

export type SubmitOutcome =
  | { readonly _tag: "bypass" }
  | { readonly _tag: "queued"; readonly buildId: number }
  | { readonly _tag: "joined"; readonly buildId: number };

interface ActiveBuild {
  readonly id: number;
  readonly requester: string;
  readonly tool: BuildTool;
  readonly real: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly command: string;
  readonly askedAt: number;
  readonly log: BuildLogStore.BuildLogWriter;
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
    readonly stopBuild: (buildId: number, reason: string) => Effect.Effect<void>;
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
  alone: (build.state === "waiting" || build.state === "building") && build.callers.size === 0,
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
  alone: false,
  logPath: entry.logPath,
});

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
      const mode: QueueMode = config.mode ?? "active";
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

          const running = activeBuilds.filter((b) => b.state === "building");
          const sameFolder = running.find((other) => other.cwd === build.cwd);
          let why = "";
          if (sameFolder !== undefined) {
            why = `build ${sameFolder.id} is still running in this folder`;
          } else if (blockedByConcurrency) {
            why = "an older build goes first";
          } else if (running.length >= maxConcurrent) {
            why = `${maxConcurrent} ${maxConcurrent === 1 ? "build is" : "builds are"} already running`;
          }

          if (why === "") {
            yield* startBuildLocked(build);
            continue;
          }

          if (sameFolder === undefined) {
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
      ) {
        if (build.endedAt !== undefined) return;
        emitNotice(build, reason);
        yield* finishBuildLocked(build, 130, "stopped");
      });

      const submit: BuildQueue["Service"]["submit"] = Effect.fn("BuildQueue.submit")(
        function* (request, caller) {
          if (mode === "bypass") {
            caller.sendBypass("build queue is off");
            return { _tag: "bypass" } satisfies SubmitOutcome;
          }

          const canonicalCwd = yield* fs
            .realPath(request.cwd)
            .pipe(Effect.orElseSucceed(() => path.resolve(request.cwd)));
          const requester = extractRequester(request.env);
          const preparedEnv = yield* prepareBuildEnv({
            fs,
            path,
            tool: request.tool,
            canonicalCwd,
            rawEnv: request.env,
          });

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
                existing.callers.add(caller);
                if (existing.state === "waiting") {
                  const reason = existing.why.length > 0 ? `; waiting: ${existing.why}` : "";
                  emitCallerNotice(
                    existing,
                    caller,
                    `back in the queue at your old place${reason}.`,
                  );
                } else {
                  emitCallerNotice(existing, caller, `joined running build #${existing.id}.`);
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
                args: [...request.args],
                command: formatBuildCommand(request.tool, request.args),
                askedAt,
                log,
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
              yield* admitLocked();
              return { _tag: "queued", buildId: id } satisfies SubmitOutcome;
            }),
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
                    if (
                      build.endedAt !== undefined ||
                      build.state !== "waiting" ||
                      build.callers.size > 0
                    ) {
                      return;
                    }
                    yield* stopBuildLocked(build, "stopped: nobody asked for it again.");
                  }),
                ),
              ),
              Effect.forkIn(scope),
            );
          }),
        );
      });

      const stopBuild: BuildQueue["Service"]["stopBuild"] = Effect.fn("BuildQueue.stopBuild")(
        function* (buildId, reason) {
          yield* gate.withPermit(
            Effect.gen(function* () {
              const build = activeBuilds.find((b) => b.id === buildId);
              if (build === undefined) return;
              yield* stopBuildLocked(build, reason);
            }),
          );
        },
      );

      const stopAll: BuildQueue["Service"]["stopAll"] = Effect.fn("BuildQueue.stopAll")(
        function* (reason) {
          yield* gate.withPermit(
            Effect.gen(function* () {
              const snapshotBuilds = Array.from(activeBuilds);
              for (const build of snapshotBuilds) {
                yield* stopBuildLocked(build, reason);
              }
            }),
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
        stopBuild,
        stopAll,
        snapshot,
      });
    }),
  );
