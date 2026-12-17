import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import * as BuildQueue from "./BuildQueue.ts";
import {
  FRAME_KIND,
  MAX_REQUEST_FRAME_BYTES,
  encodeFrame,
  makeSingleFrameReader,
  type BuildRunRequest,
} from "./Protocol.ts";
import { acquireServiceLock } from "./ServiceLock.ts";

interface FakeSpawnRecord {
  readonly input: BuildIsolation.BuildSpawnInput;
  readonly exitDeferred: Deferred.Deferred<number>;
  readonly emit: (stream: "o" | "e", text: string) => void;
  readonly complete: (exitCode: number) => Effect.Effect<void>;
  readonly getTerminateCount: () => number;
}

const makeFakeIsolation = () => {
  const spawns: Array<FakeSpawnRecord> = [];

  const service = BuildIsolation.BuildIsolation.of({
    spawn: Effect.fn("FakeIsolation.spawn")(function* (input) {
      const exitDeferred = yield* Deferred.make<number>();
      let terminateCount = 0;

      const record: FakeSpawnRecord = {
        input,
        exitDeferred,
        emit: (stream, text) => {
          input.onOutput(stream, Buffer.from(text, "utf8"));
        },
        complete: (exitCode) => Deferred.succeed(exitDeferred, exitCode).pipe(Effect.asVoid),
        getTerminateCount: () => terminateCount,
      };
      spawns.push(record);

      return {
        pid: 1000 + spawns.length,
        waitExit: Deferred.await(exitDeferred),
        terminate: Effect.sync(() => {
          terminateCount += 1;
        }),
      } satisfies BuildIsolation.IsolatedBuildHandle;
    }),
    cleanupLeftovers: Effect.void,
  });

  return {
    spawns,
    layer: Layer.succeed(BuildIsolation.BuildIsolation, service),
  };
};

interface RecordedCaller {
  readonly caller: BuildQueue.BuildCaller;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exitCodes: Array<number>;
  readonly bypassReasons: Array<string>;
  readonly awaitExit: Effect.Effect<number>;
}

const makeRecordedCaller = Effect.fn("Test.makeRecordedCaller")(function* (id: string) {
  const stdoutChunks: Array<Uint8Array> = [];
  const stderrChunks: Array<Uint8Array> = [];
  const exitCodes: Array<number> = [];
  const bypassReasons: Array<string> = [];
  const exitDeferred = yield* Deferred.make<number>();

  const caller: BuildQueue.BuildCaller = {
    id,
    sendOutput: (stream, data) => {
      if (stream === "o") stdoutChunks.push(new Uint8Array(data));
      else stderrChunks.push(new Uint8Array(data));
    },
    sendExit: (code) => {
      exitCodes.push(code);
      Deferred.doneUnsafe(exitDeferred, Effect.succeed(code));
    },
    sendBypass: (reason) => {
      bypassReasons.push(reason);
    },
  };

  return {
    caller,
    stdout: () => Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: () => Buffer.concat(stderrChunks).toString("utf8"),
    exitCodes,
    bypassReasons,
    awaitExit: Deferred.await(exitDeferred),
  } satisfies RecordedCaller;
});

const makeRequest = (overrides: Partial<BuildRunRequest> = {}): BuildRunRequest => ({
  tool: "cargo",
  real: "/usr/bin/cargo",
  cwd: "/workspace/proj-a",
  args: ["build"],
  env: { PATH: "/usr/bin" },
  ...overrides,
});

const makeQueueHarness = (config: BuildQueue.BuildQueueConfig = {}) => {
  const isolation = makeFakeIsolation();
  const logStore = BuildLogStore.makeMemoryLogStore();
  const historyStore = BuildHistoryStore.makeMemoryHistoryStore();
  const layer = BuildQueue.layer(config).pipe(
    Layer.provide(isolation.layer),
    Layer.provide(logStore.layer),
    Layer.provide(historyStore.layer),
    Layer.provide(NodeServices.layer),
  );
  return { isolation, logStore, historyStore, layer };
};

describe("BuildQueue", () => {
  it.effect("queues builds FIFO at maxConcurrent=1 and records requester or 'you'", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({ maxConcurrent: 1 });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const c1 = yield* makeRecordedCaller("c1");
        const c2 = yield* makeRecordedCaller("c2");

        const r1 = yield* queue.submit(
          makeRequest({
            cwd: "/workspace/a",
            env: { PATH: "/usr/bin", T3CODE_THREAD_ID: "thread-1" },
          }),
          c1.caller,
        );
        const r2 = yield* queue.submit(
          makeRequest({ cwd: "/workspace/b", env: { PATH: "/usr/bin" } }),
          c2.caller,
        );

        expect(r1).toEqual({ _tag: "queued", buildId: 1 });
        expect(r2).toEqual({ _tag: "queued", buildId: 2 });
        expect(harness.isolation.spawns).toHaveLength(1);
        expect(c2.stderr()).toContain("waiting: 1 build is already running.");

        const snapDuring = yield* queue.snapshot;
        expect(snapDuring.builds.map((b) => [b.id, b.requester, b.state])).toEqual([
          [1, "thread-1", "building"],
          [2, "you", "waiting"],
        ]);

        harness.isolation.spawns[0]!.emit("o", "built a\n");
        yield* harness.isolation.spawns[0]!.complete(0);
        expect(yield* c1.awaitExit).toBe(0);
        expect(c1.stdout()).toBe("built a\n");

        expect(harness.isolation.spawns).toHaveLength(2);
        expect(c2.stderr()).toContain("started after waiting");
        harness.isolation.spawns[1]!.emit("e", "error[E0308]\n");
        yield* harness.isolation.spawns[1]!.complete(101);
        expect(yield* c2.awaitExit).toBe(101);
        expect(c2.stderr()).toContain("error[E0308]");

        expect(
          harness.historyStore.entries.map((e) => [e.id, e.requester, e.state, e.exitCode]),
        ).toEqual([
          [1, "thread-1", "passed", 0],
          [2, "you", "failed", 101],
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "serializes builds in the same folder while running different folders up to maxConcurrent",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 2 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");

          yield* queue.submit(makeRequest({ cwd: "/workspace/a", args: ["build"] }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/a", args: ["test"] }), c2.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/b", args: ["build"] }), c3.caller);

          expect(harness.isolation.spawns).toHaveLength(2);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3]);
          expect(c2.stderr()).toContain("build 1 is still running in this folder");

          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(3);
          expect(harness.isolation.spawns[2]!.input.buildId).toBe(2);

          yield* harness.isolation.spawns[1]!.complete(0);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c3.awaitExit).toBe(0);
          expect(yield* c2.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("rejoins a running build on exact key match without stopping or duplicating it", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const c1 = yield* makeRecordedCaller("c1");
        const c2 = yield* makeRecordedCaller("c2");
        const cDifferentTool = yield* makeRecordedCaller("c-tool");
        const cDifferentRequester = yield* makeRecordedCaller("c-req");

        const req = makeRequest({
          tool: "cargo",
          cwd: "/workspace/a",
          args: ["build", "--release"],
          env: { PATH: "/usr/bin", T3CODE_THREAD_ID: "t1" },
        });
        const first = yield* queue.submit(req, c1.caller);
        expect(first).toEqual({ _tag: "queued", buildId: 1 });

        yield* queue.detachCaller(1, c1.caller);
        // Advancing past rejoinTimeoutMs must NOT stop an actively building job.
        yield* TestClock.adjust(Duration.millis(10_000));
        expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);

        const snapAlone = yield* queue.snapshot;
        expect(snapAlone.builds[0]?.state).toBe("building");
        expect(snapAlone.builds[0]?.alone).toBe(true);

        // Mismatched tool or requester must NOT join build 1.
        const diffTool = yield* queue.submit(
          { ...req, tool: "dotnet", real: "/usr/bin/dotnet" },
          cDifferentTool.caller,
        );
        expect(diffTool).toEqual({ _tag: "queued", buildId: 2 });

        const diffRequester = yield* queue.submit(
          { ...req, env: { PATH: "/usr/bin", T3CODE_THREAD_ID: "t2" } },
          cDifferentRequester.caller,
        );
        expect(diffRequester).toEqual({ _tag: "queued", buildId: 3 });

        // Exact match on tool + cwd + args + requester attaches to running build 1.
        const joined = yield* queue.submit(req, c2.caller);
        expect(joined).toEqual({ _tag: "joined", buildId: 1 });
        expect(harness.isolation.spawns).toHaveLength(1);
        expect(c2.stderr()).toContain("joined running build #1.");

        harness.isolation.spawns[0]!.emit("o", "live after rejoin\n");
        yield* harness.isolation.spawns[0]!.complete(0);

        expect(yield* c2.awaitExit).toBe(0);
        expect(c2.stdout()).toBe("live after rejoin\n");
        expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(1);

        yield* queue.stopAll("done");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "keeps FIFO place when rejoining a waiting build and expires abandoned waiting builds",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c2Rejoin = yield* makeRecordedCaller("c2-rejoin");
          const c3 = yield* makeRecordedCaller("c3");
          const c4 = yield* makeRecordedCaller("c4");

          yield* queue.submit(makeRequest({ cwd: "/workspace/a" }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/b" }), c2.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/c" }), c3.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/d" }), c4.caller);

          // Detach build 2 (will rejoin) and build 3 (abandoned -> expires).
          yield* queue.detachCaller(2, c2.caller);
          yield* queue.detachCaller(3, c3.caller);
          yield* TestClock.adjust(Duration.millis(2_000));

          const rejoined = yield* queue.submit(
            makeRequest({ cwd: "/workspace/b" }),
            c2Rejoin.caller,
          );
          expect(rejoined).toEqual({ _tag: "joined", buildId: 2 });
          expect(c2Rejoin.stderr()).toContain("back in the queue at your old place");

          // Advance past build 3's rejoin window; build 3 expires, build 2 stays alive ahead of build 4.
          yield* TestClock.adjust(Duration.millis(4_000));
          const snapAfterExpire = yield* queue.snapshot;
          expect(snapAfterExpire.builds.find((b) => b.id === 3)?.state).toBe("stopped");
          expect(snapAfterExpire.builds.find((b) => b.id === 2)?.state).toBe("waiting");

          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          // Build 2 kept its place ahead of Build 4.
          expect(harness.isolation.spawns[1]!.input.buildId).toBe(2);

          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2Rejoin.awaitExit).toBe(0);
          expect(harness.isolation.spawns[2]!.input.buildId).toBe(4);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c4.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("stops a build idempotently without double termination or duplicate history", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({ maxConcurrent: 1 });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const c1 = yield* makeRecordedCaller("c1");

        yield* queue.submit(makeRequest({ cwd: "/workspace/a" }), c1.caller);
        yield* queue.stopBuild(1, "stopped once");
        yield* queue.stopBuild(1, "stopped twice");

        expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(1);
        expect(c1.exitCodes).toEqual([130]);
        expect(harness.historyStore.entries).toHaveLength(1);
        expect(harness.historyStore.entries[0]?.state).toBe("stopped");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("returns bypass immediately when queue mode is bypass", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({ mode: "bypass" });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const c1 = yield* makeRecordedCaller("c1");

        const outcome = yield* queue.submit(makeRequest(), c1.caller);
        expect(outcome).toEqual({ _tag: "bypass" });
        expect(c1.bypassReasons).toEqual(["build queue is off"]);
        expect(harness.isolation.spawns).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "strips secrets and outside-project CARGO_TARGET_DIR while keeping inside-project overrides",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-env-" });
        const projectDir = path.join(tempRoot, "proj");
        const sharedTarget = path.join(tempRoot, "everyone");
        const insideTarget = path.join(projectDir, "target-custom");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        yield* fs.writeFileString(path.join(projectDir, "Cargo.toml"), '[package]\nname="p"\n');

        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");

          yield* queue.submit(
            makeRequest({
              cwd: projectDir,
              env: {
                PATH: "/usr/bin",
                RUSTFLAGS: "-Dwarnings",
                CARGO_TARGET_DIR: sharedTarget,
                CARGO_BUILD_TARGET_DIR: sharedTarget,
                OPENAI_API_KEY: "sk-secret",
                GITHUB_TOKEN: "ghp_secret",
                T3CODE_THREAD_ID: "thread-9",
                T3CODE_AUTH_TOKEN: "auth-secret",
                MY_API_SECRET: "nope",
              },
            }),
            c1.caller,
          );

          const env1 = harness.isolation.spawns[0]!.input.env;
          expect(env1.RUSTFLAGS).toBe("-Dwarnings");
          expect(env1.MOORAGE_BUILD_INSIDE).toBe("1");
          expect(env1.CARGO_TARGET_DIR).toBeUndefined();
          expect(env1.CARGO_BUILD_TARGET_DIR).toBeUndefined();
          expect(env1.OPENAI_API_KEY).toBeUndefined();
          expect(env1.GITHUB_TOKEN).toBeUndefined();
          expect(env1.T3CODE_AUTH_TOKEN).toBeUndefined();
          expect(env1.MY_API_SECRET).toBeUndefined();

          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);

          yield* queue.submit(
            makeRequest({
              cwd: projectDir,
              env: {
                PATH: "/usr/bin",
                CARGO_TARGET_DIR: insideTarget,
              },
            }),
            c2.caller,
          );

          const env2 = harness.isolation.spawns[1]!.input.env;
          expect(env2.CARGO_TARGET_DIR).toBe(insideTarget);
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Protocol, storage, and lock hardening", () => {
  it("rejects unknown frame kinds, oversized frames on header, and truncated frames", () => {
    const allowed = new Set<number>([FRAME_KIND.RUN_REQUEST, FRAME_KIND.SNAPSHOT_REQUEST]);

    const badKind = makeSingleFrameReader({
      allowedKinds: allowed,
      maxBytes: MAX_REQUEST_FRAME_BYTES,
    });
    const kindResult = badKind.push(encodeFrame(FRAME_KIND.STDOUT, "nope"));
    expect(kindResult._tag).toBe("error");
    if (kindResult._tag === "error") {
      expect(kindResult.error.reason).toBe("unknown-kind");
    }

    const oversized = makeSingleFrameReader({
      allowedKinds: allowed,
      maxBytes: MAX_REQUEST_FRAME_BYTES,
    });
    const oversizedHeader = Buffer.alloc(5);
    oversizedHeader[0] = FRAME_KIND.RUN_REQUEST;
    oversizedHeader.writeUInt32LE(MAX_REQUEST_FRAME_BYTES + 1, 1);
    const sizeResult = oversized.push(oversizedHeader);
    expect(sizeResult._tag).toBe("error");
    if (sizeResult._tag === "error") {
      expect(sizeResult.error.reason).toBe("oversized");
    }

    const truncated = makeSingleFrameReader({
      allowedKinds: allowed,
      maxBytes: MAX_REQUEST_FRAME_BYTES,
    });
    expect(truncated.push(Buffer.from([FRAME_KIND.RUN_REQUEST, 10, 0, 0, 0, 1, 2]))).toEqual({
      _tag: "incomplete",
    });
    expect(truncated.eof().reason).toBe("truncated");
  });

  it.effect("skips corrupt lines in history.jsonl on startup without bricking the service", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-history-" });
      const historyPath = path.join(dir, "history.jsonl");

      const validLine = JSON.stringify({
        id: 7,
        requester: "you",
        tool: "cargo",
        cwd: "/workspace/a",
        args: ["build"],
        command: "cargo build",
        state: "passed",
        askedAt: 100,
        startedAt: 110,
        endedAt: 200,
        exitCode: 0,
        logPath: "/tmp/7.log",
      });
      yield* fs.writeFileString(
        historyPath,
        `${validLine}\n{corrupt truncated json\n{"id":"wrong-type"}\n`,
      );

      const loaded = yield* Effect.gen(function* () {
        const store = yield* BuildHistoryStore.BuildHistoryStore;
        return yield* store.load;
      }).pipe(Effect.provide(BuildHistoryStore.layerFile({ historyPath })));

      expect(loaded.nextId).toBe(8);
      expect(loaded.entries).toHaveLength(1);
      expect(loaded.entries[0]?.id).toBe(7);
      expect(loaded.skippedCorruptLines).toBe(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("truncates async build logs cleanly at maxLogBytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-log-" });
      const logsDir = path.join(dir, "logs");

      const logPath = yield* Effect.gen(function* () {
        const store = yield* BuildLogStore.BuildLogStore;
        const writer = yield* store.open(1);
        writer.write(Buffer.from("0123456789", "utf8"));
        writer.write(Buffer.from("abcdefghij", "utf8"));
        writer.write(Buffer.from("should-not-appear", "utf8"));
        yield* writer.close;
        return writer.path;
      }).pipe(Effect.provide(BuildLogStore.layerFile({ logsDir, maxLogBytes: 12 })));

      const content = yield* fs.readFileString(logPath);
      expect(content).toContain("0123456789ab");
      expect(content).toContain("log truncated at 12 bytes.");
      expect(content).not.toContain("should-not-appear");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("enforces single-instance lock and rejects symlinked runtime directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-lock-" });
      const stateDir = path.join(dir, "state");
      const socketDir = path.join(dir, "run");
      const lockPath = path.join(stateDir, "service.lock.sqlite");

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* acquireServiceLock({ stateDir, socketDir, lockPath });

          const secondError = yield* Effect.scoped(
            acquireServiceLock({ stateDir, socketDir, lockPath }),
          ).pipe(Effect.flip);
          expect(secondError._tag).toBe("BuildServiceAlreadyRunningError");
        }),
      );

      // Lock is released once the first scope closes.
      yield* Effect.scoped(acquireServiceLock({ stateDir, socketDir, lockPath }));

      const symlinkDir = path.join(dir, "sym-run");
      yield* fs.symlink(socketDir, symlinkDir);
      const symlinkError = yield* Effect.scoped(
        acquireServiceLock({ stateDir, socketDir: symlinkDir, lockPath }),
      ).pipe(Effect.flip);
      expect(symlinkError._tag).toBe("UnsafeRuntimeDirectoryError");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
