import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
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
import { resolveRuntimePaths } from "./RuntimePaths.ts";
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
    backend: "process-group",
    slice: "test-fake.slice",
    cleanupLeftovers: Effect.void,
    readSliceMemory: Effect.undefined,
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
        readMemory: Effect.undefined,
      } satisfies BuildIsolation.IsolatedBuildHandle;
    }),
  });

  return {
    spawns,
    layer: Layer.succeed(BuildIsolation.BuildIsolation, service),
  };
};

interface RecordedCaller {
  readonly caller: BuildQueue.BuildCaller;
  readonly acks: Array<number>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exitCodes: Array<number>;
  readonly bypasses: Array<string>;
  readonly awaitExit: Effect.Effect<number>;
}

const makeRecordedCaller = Effect.fn("Test.makeRecordedCaller")(function* (
  id: string,
  options: { readonly closed?: boolean } = {},
) {
  const acks: Array<number> = [];
  const stdoutChunks: Array<Uint8Array> = [];
  const stderrChunks: Array<Uint8Array> = [];
  const exitCodes: Array<number> = [];
  const bypasses: Array<string> = [];
  const exitDeferred = yield* Deferred.make<number>();

  const caller: BuildQueue.BuildCaller = {
    id,
    sendAck: (buildId) => {
      acks.push(buildId);
    },
    sendOutput: (stream, data) => {
      if (stream === "o") stdoutChunks.push(new Uint8Array(data));
      else stderrChunks.push(new Uint8Array(data));
    },
    sendExit: (code) => {
      exitCodes.push(code);
      Deferred.doneUnsafe(exitDeferred, Effect.succeed(code));
    },
    sendBypass: (reason) => {
      bypasses.push(reason);
    },
    isClosed: () => options.closed ?? false,
  };

  return {
    caller,
    acks,
    stdout: () => Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: () => Buffer.concat(stderrChunks).toString("utf8"),
    exitCodes,
    bypasses,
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
        expect(c1.acks).toEqual([1]);
        expect(c2.acks).toEqual([2]);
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
    "admits by cargo workspace and dotnet solution root while keeping rejoin keyed by cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-project-" });

        const cargoWs = path.join(root, "cargo-ws");
        const cargoMember = path.join(cargoWs, "crates", "a");
        const cargoOther = path.join(root, "cargo-other");
        yield* fs.makeDirectory(cargoMember, { recursive: true });
        yield* fs.makeDirectory(cargoOther, { recursive: true });
        yield* fs.writeFileString(
          path.join(cargoWs, "Cargo.toml"),
          '[workspace]\nmembers = ["crates/a"]\n',
        );
        yield* fs.writeFileString(path.join(cargoMember, "Cargo.toml"), '[package]\nname="a"\n');
        yield* fs.writeFileString(path.join(cargoOther, "Cargo.toml"), '[package]\nname="o"\n');

        const dotnetRepo = path.join(root, "dotnet-repo");
        const dotnetA = path.join(dotnetRepo, "src", "A");
        const dotnetB = path.join(dotnetRepo, "src", "B");
        const dotnetOther = path.join(root, "dotnet-other");
        yield* fs.makeDirectory(dotnetA, { recursive: true });
        yield* fs.makeDirectory(dotnetB, { recursive: true });
        yield* fs.makeDirectory(dotnetOther, { recursive: true });
        yield* fs.writeFileString(path.join(dotnetRepo, "App.sln"), "");
        yield* fs.writeFileString(path.join(dotnetA, "A.csproj"), "<Project />");
        yield* fs.writeFileString(path.join(dotnetB, "B.csproj"), "<Project />");
        yield* fs.writeFileString(path.join(dotnetOther, "Other.csproj"), "<Project />");

        const harness = makeQueueHarness({ maxConcurrent: 2 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");

          // Same Cargo workspace (/cargo-ws and /cargo-ws/crates/a) must serialize, and must NOT rejoin each other.
          const r1 = yield* queue.submit(makeRequest({ cwd: cargoWs, args: ["build"] }), c1.caller);
          const r2 = yield* queue.submit(
            makeRequest({ cwd: cargoMember, args: ["build"] }),
            c2.caller,
          );
          const r3 = yield* queue.submit(
            makeRequest({ cwd: cargoOther, args: ["build"] }),
            c3.caller,
          );

          expect(r1).toEqual({ _tag: "queued", buildId: 1 });
          expect(r2).toEqual({ _tag: "queued", buildId: 2 });
          expect(r3).toEqual({ _tag: "queued", buildId: 3 });
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3]);
          expect(c2.stderr()).toContain("build 1 is still running in this project");

          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3, 2]);

          yield* harness.isolation.spawns[1]!.complete(0);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c3.awaitExit).toBe(0);
          expect(yield* c2.awaitExit).toBe(0);

          // Same dotnet solution (src/A and src/B under App.sln) must serialize while dotnet-other runs concurrently.
          const d1 = yield* makeRecordedCaller("d1");
          const d2 = yield* makeRecordedCaller("d2");
          const d3 = yield* makeRecordedCaller("d3");

          yield* queue.submit(
            makeRequest({ tool: "dotnet", real: "/usr/bin/dotnet", cwd: dotnetA, args: ["build"] }),
            d1.caller,
          );
          yield* queue.submit(
            makeRequest({ tool: "dotnet", real: "/usr/bin/dotnet", cwd: dotnetB, args: ["build"] }),
            d2.caller,
          );
          yield* queue.submit(
            makeRequest({
              tool: "dotnet",
              real: "/usr/bin/dotnet",
              cwd: dotnetOther,
              args: ["build"],
            }),
            d3.caller,
          );

          expect(harness.isolation.spawns.slice(3).map((s) => s.input.buildId)).toEqual([4, 6]);
          expect(d2.stderr()).toContain("build 4 is still running in this project");

          yield* harness.isolation.spawns[3]!.complete(0);
          expect(yield* d1.awaitExit).toBe(0);
          expect(harness.isolation.spawns.slice(3).map((s) => s.input.buildId)).toEqual([4, 6, 5]);

          yield* harness.isolation.spawns[4]!.complete(0);
          yield* harness.isolation.spawns[5]!.complete(0);
          expect(yield* d3.awaitExit).toBe(0);
          expect(yield* d2.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejoins a running build on exact key match and replays earlier output before live output without gaps or duplicates",
    () =>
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

          harness.isolation.spawns[0]!.emit("o", "before detach\n");
          harness.isolation.spawns[0]!.emit("e", "warn before\n");

          yield* queue.detachCaller(1, c1.caller);
          // Advancing past rejoinTimeoutMs must NOT stop an actively building job.
          yield* TestClock.adjust(Duration.millis(10_000));
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);

          harness.isolation.spawns[0]!.emit("o", "while alone\n");

          const snapAlone = yield* queue.snapshot;
          expect(snapAlone.builds[0]?.state).toBe("building");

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

          // Exact match on tool + cwd + args + requester attaches to running build 1 and replays earlier output.
          const joined = yield* queue.submit(req, c2.caller);
          expect(joined).toEqual({ _tag: "joined", buildId: 1 });
          expect(c2.acks).toEqual([1]);
          expect(harness.isolation.spawns).toHaveLength(1);
          expect(c2.stderr()).toBe("[builds] joined running build #1.\nwarn before\n");

          harness.isolation.spawns[0]!.emit("o", "live after rejoin\n");
          yield* harness.isolation.spawns[0]!.complete(0);

          expect(yield* c2.awaitExit).toBe(0);
          expect(c2.stdout()).toBe("before detach\nwhile alone\nlive after rejoin\n");
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(1);

          yield* queue.shutdown;
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "keeps FIFO place when rejoining a waiting build and finishes expired abandoned builds cleanly",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c2Rejoin = yield* makeRecordedCaller("c2-rejoin");
          const c3 = yield* makeRecordedCaller("c3");
          const c3AfterExpire = yield* makeRecordedCaller("c3-after-expire");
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

          // Advance past build 3's rejoin window; build 3 expires completely (history, active list, closed log).
          yield* TestClock.adjust(Duration.millis(4_000));
          const snapAfterExpire = yield* queue.snapshot;
          expect(snapAfterExpire.builds.filter((b) => b.id === 3)).toHaveLength(1);
          expect(snapAfterExpire.builds.find((b) => b.id === 3)?.state).toBe("stopped");
          expect(snapAfterExpire.builds.find((b) => b.id === 2)?.state).toBe("waiting");
          expect(harness.historyStore.entries.find((e) => e.id === 3)).toMatchObject({
            id: 3,
            state: "stopped",
            exitCode: 130,
          });
          expect(harness.logStore.isClosed(3)).toBe(true);

          // Re-submitting build 3's request creates a new build (proving build 3 was removed from activeBuilds).
          const resubmitted = yield* queue.submit(
            makeRequest({ cwd: "/workspace/c" }),
            c3AfterExpire.caller,
          );
          expect(resubmitted).toEqual({ _tag: "queued", buildId: 5 });

          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          // Build 2 kept its place ahead of Build 4 and Build 5.
          expect(harness.isolation.spawns[1]!.input.buildId).toBe(2);

          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2Rejoin.awaitExit).toBe(0);
          expect(harness.isolation.spawns[2]!.input.buildId).toBe(4);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c4.awaitExit).toBe(0);
          expect(harness.isolation.spawns[3]!.input.buildId).toBe(5);
          yield* harness.isolation.spawns[3]!.complete(0);
          expect(yield* c3AfterExpire.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("never starts a build for a caller that left before its request was handled", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const gone = yield* makeRecordedCaller("gone", { closed: true });

        // The shim already gave up and built directly; starting here would build the same target twice.
        const outcome = yield* queue.submit(makeRequest(), gone.caller);
        expect(harness.isolation.spawns).toHaveLength(0);
        expect(outcome._tag).toBe("queued");

        if (outcome._tag === "queued") {
          yield* queue.detachCaller(outcome.buildId, gone.caller);
        }
        yield* TestClock.adjust(Duration.millis(5_000));
        const [entry] = harness.historyStore.entries;
        expect(entry?.state).toBe("stopped");
        expect(harness.isolation.spawns).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "does not start an abandoned waiting build at the front, admits active builds ahead, and starts immediately on rejoin",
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
          const c4Rejoin = yield* makeRecordedCaller("c4-rejoin");
          const c5 = yield* makeRecordedCaller("c5");
          const c6 = yield* makeRecordedCaller("c6");

          yield* queue.submit(makeRequest({ cwd: "/workspace/a" }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/b" }), c2.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/c" }), c3.caller);

          // Abandon build 2 while build 1 is running.
          yield* queue.detachCaller(2, c2.caller);

          // Build 1 finishes -> build 2 is skipped; build 3 (with caller) is admitted ahead of build 2.
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3]);

          // Build 3 finishes while build 2 is still alone -> slot stays idle, build 2 does NOT start.
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c3.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(2);

          // Caller rejoins build 2 within the rejoin window -> build 2 starts immediately.
          yield* TestClock.adjust(Duration.millis(2_000));
          const rejoined2 = yield* queue.submit(
            makeRequest({ cwd: "/workspace/b" }),
            c2Rejoin.caller,
          );
          expect(rejoined2).toEqual({ _tag: "joined", buildId: 2 });
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3, 2]);

          // Queue build 4 (will detach and rejoin while busy) and build 5 (admitted ahead of 4).
          yield* queue.submit(makeRequest({ cwd: "/workspace/d" }), c4.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/e" }), c5.caller);
          yield* queue.detachCaller(4, c4.caller);

          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c2Rejoin.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3, 2, 5]);

          // Queue build 6 behind build 4, then rejoin build 4 while build 5 is running: build 4 keeps its place ahead of 6.
          yield* queue.submit(makeRequest({ cwd: "/workspace/f" }), c6.caller);
          const rejoined4 = yield* queue.submit(
            makeRequest({ cwd: "/workspace/d" }),
            c4Rejoin.caller,
          );
          expect(rejoined4).toEqual({ _tag: "joined", buildId: 4 });

          yield* harness.isolation.spawns[3]!.complete(0);
          expect(yield* c5.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3, 2, 5, 4]);

          yield* harness.isolation.spawns[4]!.complete(0);
          expect(yield* c4Rejoin.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3, 2, 5, 4, 6]);
          yield* harness.isolation.spawns[5]!.complete(0);
          expect(yield* c6.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "passes caller environment through unchanged with MOORAGE_BUILD_INSIDE and never retains it in snapshots or history",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");

          yield* queue.submit(
            makeRequest({
              cwd: "/workspace/a",
              env: {
                PATH: "/usr/bin",
                RUSTFLAGS: "-Dwarnings",
                AWS_PROFILE: "prod-build",
                OPENAI_API_KEY: "sk-caller-val",
                GITHUB_TOKEN: "ghp_caller_val",
                T3CODE_THREAD_ID: "thread-9",
                MY_API_SECRET: "build-script-var",
              },
            }),
            c1.caller,
          );

          const spawnEnv = harness.isolation.spawns[0]!.input.env;
          expect(spawnEnv.RUSTFLAGS).toBe("-Dwarnings");
          expect(spawnEnv.AWS_PROFILE).toBe("prod-build");
          expect(spawnEnv.OPENAI_API_KEY).toBe("sk-caller-val");
          expect(spawnEnv.GITHUB_TOKEN).toBe("ghp_caller_val");
          expect(spawnEnv.MY_API_SECRET).toBe("build-script-var");
          expect(spawnEnv.MOORAGE_BUILD_INSIDE).toBe("1");
          expect(spawnEnv.MSBUILDDISABLENODEREUSE).toBeUndefined();
          expect(spawnEnv.UseSharedCompilation).toBeUndefined();

          const snapDuring = JSON.stringify(yield* queue.snapshot);
          expect(snapDuring).not.toContain("sk-caller-val");
          expect(snapDuring).not.toContain("ghp_caller_val");
          expect(snapDuring).not.toContain("build-script-var");

          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);

          // Queued dotnet builds disable MSBuild node reuse and shared compilation.
          const d1 = yield* makeRecordedCaller("d1");
          yield* queue.submit(
            makeRequest({
              tool: "dotnet",
              real: "/usr/bin/dotnet",
              cwd: "/workspace/dotnet-a",
              env: {
                PATH: "/usr/bin",
                MSBUILDDISABLENODEREUSE: "0",
                UseSharedCompilation: "true",
              },
            }),
            d1.caller,
          );
          const dotnetEnv = harness.isolation.spawns[1]!.input.env;
          expect(dotnetEnv.MOORAGE_BUILD_INSIDE).toBe("1");
          expect(dotnetEnv.MSBUILDDISABLENODEREUSE).toBe("1");
          expect(dotnetEnv.UseSharedCompilation).toBe("false");
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* d1.awaitExit).toBe(0);

          const historyJson = JSON.stringify(harness.historyStore.entries);
          expect(historyJson).not.toContain("sk-caller-val");
          expect(historyJson).not.toContain("ghp_caller_val");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "stops a build with no output for 20 minutes (exit 124), resets on output, and admits waiting builds",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");

          yield* queue.submit(makeRequest({ cwd: "/workspace/silent" }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/next" }), c2.caller);
          expect(harness.isolation.spawns).toHaveLength(1);

          // Output at 15 minutes resets the 20-minute silence deadline.
          yield* TestClock.adjust(Duration.minutes(15));
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);
          harness.isolation.spawns[0]!.emit("o", "still compiling\n");

          // 19 minutes after output (34m total) is still alive.
          yield* TestClock.adjust(Duration.minutes(19));
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);
          expect(c1.exitCodes).toEqual([]);

          // At 20 minutes of silence, the build is stopped with exit 124 and build 2 starts.
          yield* TestClock.adjust(Duration.minutes(1));
          expect(yield* c1.awaitExit).toBe(124);
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(1);
          expect(c1.stderr()).toContain("[builds] stopped: no output in 20 minutes.");
          expect(harness.historyStore.entries.find((e) => e.id === 1)).toMatchObject({
            id: 1,
            state: "stopped",
            exitCode: 124,
          });

          expect(harness.isolation.spawns).toHaveLength(2);
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "shutdown stops running builds with exit 75, bypasses waiting callers, and starts nothing on the way out",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");

          yield* queue.submit(makeRequest({ cwd: "/workspace/running" }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/waiting" }), c2.caller);
          expect(harness.isolation.spawns).toHaveLength(1);

          yield* queue.shutdown;

          expect(harness.isolation.spawns).toHaveLength(1);
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(1);
          expect(yield* c1.awaitExit).toBe(75);
          expect(c1.stderr()).toContain(
            "[builds] the build service closed; run the command again.",
          );

          expect(c2.exitCodes).toEqual([]);
          expect(c2.bypasses).toEqual(["the build service is closing"]);
          expect(harness.logStore.isClosed(2)).toBe(true);

          // Requests arriving during or after shutdown bypass without starting anything.
          const after = yield* queue.submit(makeRequest({ cwd: "/workspace/late" }), c3.caller);
          expect(after).toEqual({ _tag: "bypassed" });
          expect(c3.bypasses).toEqual(["the build service is closing"]);
          expect(harness.isolation.spawns).toHaveLength(1);

          const snap = yield* queue.snapshot;
          expect(
            snap.builds.filter((b) => b.state === "building" || b.state === "waiting"),
          ).toEqual([]);
          expect(
            harness.historyStore.entries.map((e) => [e.id, e.state, e.exitCode, e.startedAt]),
          ).toEqual([
            [1, "stopped", 75, expect.any(Number)],
            [2, "stopped", 75, undefined],
          ]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

describe("Protocol, paths, storage, and lock hardening", () => {
  it.effect("resolves one socket path independent of XDG_RUNTIME_DIR", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-paths-" });
      const runUserBase = path.join(root, "run-user");
      const home = path.join(root, "home");
      const uid = process.getuid?.() ?? 1000;
      const uidDir = path.join(runUserBase, String(uid));
      yield* fs.makeDirectory(uidDir, { recursive: true });

      const withXdg = yield* resolveRuntimePaths({ uid, runUserBaseDir: runUserBase }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { HOME: home, XDG_RUNTIME_DIR: "/tmp/should-be-ignored" },
            }),
          ),
        ),
      );
      const withoutXdg = yield* resolveRuntimePaths({ uid, runUserBaseDir: runUserBase }).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } }))),
      );

      expect(withXdg.socketPath).toBe(path.join(uidDir, "moorage-builds", "service.sock"));
      expect(withoutXdg.socketPath).toBe(withXdg.socketPath);

      // Falls back to ~/.local/state/moorage-builds/service.sock when /run/user/<uid> is absent.
      const fallback = yield* resolveRuntimePaths({
        uid,
        runUserBaseDir: path.join(root, "missing-run-user"),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { HOME: home, XDG_RUNTIME_DIR: "/tmp/should-be-ignored" },
            }),
          ),
        ),
      );
      expect(fallback.socketPath).toBe(
        path.join(home, ".local", "state", "moorage-builds", "service.sock"),
      );

      // Absolute MOORAGE_BUILD_SOCKET overrides; relative MOORAGE_BUILD_SOCKET is ignored.
      const explicitPath = path.join(root, "custom.sock");
      const explicit = yield* resolveRuntimePaths({ uid, runUserBaseDir: runUserBase }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { HOME: home, MOORAGE_BUILD_SOCKET: explicitPath },
            }),
          ),
        ),
      );
      expect(explicit.socketPath).toBe(explicitPath);

      const relativeIgnored = yield* resolveRuntimePaths({ uid, runUserBaseDir: runUserBase }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { HOME: home, MOORAGE_BUILD_SOCKET: "relative/service.sock" },
            }),
          ),
        ),
      );
      expect(relativeIgnored.socketPath).toBe(path.join(uidDir, "moorage-builds", "service.sock"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("falls back to process-group isolation when no systemd user session is available", () =>
    Effect.gen(function* () {
      const isolation = yield* BuildIsolation.BuildIsolation;
      expect(isolation.backend).toBe("process-group");
      const chunks: Array<Uint8Array> = [];
      const handle = yield* isolation.spawn({
        buildId: 1,
        real: "/bin/sh",
        cwd: "/tmp",
        args: ["-c", "echo fallback-ok"],
        env: { PATH: "/usr/bin:/bin" },
        onOutput: (_stream, data) => {
          chunks.push(new Uint8Array(data));
        },
      });
      const exitCode = yield* handle.waitExit;
      expect(exitCode).toBe(0);
      expect(Buffer.concat(chunks).toString("utf8").trim()).toBe("fallback-ok");
      expect(yield* handle.readMemory).toBeUndefined();
    }).pipe(
      Effect.provide(
        BuildIsolation.layer({ slice: "t3buildtest_fallback.slice" }).pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { PATH: "", XDG_RUNTIME_DIR: "" } }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );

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

  it.live("enforces single-instance lock", () =>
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
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
