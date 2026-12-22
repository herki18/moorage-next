import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as BuildEstimateStore from "./BuildEstimateStore.ts";
import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import * as BuildQueue from "./BuildQueue.ts";
import { resolveRuntimePaths } from "@t3tools/build-service-client/paths";
import {
  FRAME_KIND,
  MAX_REQUEST_FRAME_BYTES,
  encodeFrame,
  makeSingleFrameReader,
  type BuildRunRequest,
} from "@t3tools/build-service-client/protocol";
import * as QueueStateStore from "./QueueStateStore.ts";
import { awaitExecutableUpdateRestart, makeExecutableReplacementDetector } from "./SelfRestart.ts";
import { acquireServiceLock } from "./ServiceLock.ts";
import * as SystemMemory from "./SystemMemory.ts";

const GIB = BuildEstimateStore.BYTES_PER_GIB;
const MIB = 1024 * 1024;

interface FakeSpawnRecord {
  readonly input: BuildIsolation.BuildSpawnInput;
  readonly exitDeferred: Deferred.Deferred<number>;
  readonly emit: (stream: "o" | "e", text: string) => void;
  readonly setMemory: (reading: BuildIsolation.BuildScopeMemory | undefined) => void;
  readonly setCpuMs: (total: number) => void;
  readonly complete: (exitCode: number) => Effect.Effect<void>;
  readonly getTerminateCount: () => number;
}

const makeFakeIsolation = (
  options: { readonly terminateDelay?: Duration.Duration | undefined } = {},
) => {
  const spawns: Array<FakeSpawnRecord> = [];
  const totalLimits: Array<number> = [];
  const spawnQueue = Queue.unbounded<FakeSpawnRecord>().pipe(Effect.runSync);

  const service = BuildIsolation.BuildIsolation.of({
    backend: "process-group",
    slice: "test-fake.slice",
    cleanupLeftovers: Effect.void,
    limitTotalMemory: (bytes) => Effect.sync(() => void totalLimits.push(bytes)),
    spawn: Effect.fn("FakeIsolation.spawn")(function* (input) {
      const exitDeferred = yield* Deferred.make<number>();
      let terminateCount = 0;
      let memoryReading: BuildIsolation.BuildScopeMemory | undefined;

      let cpuMs: number | undefined;

      const record: FakeSpawnRecord = {
        input,
        exitDeferred,
        emit: (stream, text) => {
          input.onOutput(stream, Buffer.from(text, "utf8"));
        },
        setMemory: (reading) => {
          memoryReading = reading;
        },
        setCpuMs: (total) => {
          cpuMs = total;
        },
        complete: (exitCode) => Deferred.succeed(exitDeferred, exitCode).pipe(Effect.asVoid),
        getTerminateCount: () => terminateCount,
      };
      spawns.push(record);
      yield* Queue.offer(spawnQueue, record);

      return {
        pid: 1000 + spawns.length,
        waitExit: Deferred.await(exitDeferred),
        terminate: Effect.sleep(options.terminateDelay ?? Duration.zero).pipe(
          Effect.andThen(
            Effect.sync(() => {
              terminateCount += 1;
            }),
          ),
        ),
        readMemory: Effect.sync(() => memoryReading),
        readCpuMs: Effect.sync(() => cpuMs),
        ranOutOfMemory: Effect.succeed(false),
        closeOutput: () => Effect.void,
      } satisfies BuildIsolation.IsolatedBuildHandle;
    }),
  });

  return {
    spawns,
    /** The next build to start. In a git repository that is only once git has been asked. */
    nextSpawn: Queue.take(spawnQueue),
    totalLimits,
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
  readonly retries: Array<number>;
  readonly isDisconnected: () => boolean;
  readonly fallBehind: (bytes: number) => void;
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
  const retries: Array<number> = [];
  const exitDeferred = yield* Deferred.make<number>();
  let behindBytes = 0;
  let caughtUp = Deferred.makeUnsafe<void>();
  let disconnected = false;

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
    sendRetry: (askedAt) => {
      retries.push(askedAt);
    },
    isClosed: () => disconnected || (options.closed ?? false),
    behindBytes: () => behindBytes,
    caughtUp: Effect.suspend(() => Deferred.await(caughtUp)),
    disconnect: () => {
      disconnected = true;
    },
    isOutputClosed: () => false,
  };

  return {
    caller,
    acks,
    stdout: () => Buffer.concat(stdoutChunks).toString("utf8"),
    stderr: () => Buffer.concat(stderrChunks).toString("utf8"),
    exitCodes,
    bypasses,
    retries,
    isDisconnected: () => disconnected,
    fallBehind: (bytes) => {
      behindBytes = bytes;
      if (bytes === 0) Deferred.doneUnsafe(caughtUp, Effect.void);
      else caughtUp = Deferred.makeUnsafe<void>();
    },
    awaitExit: Deferred.await(exitDeferred),
  } satisfies RecordedCaller;
});

const makeRequest = (overrides: Partial<BuildRunRequest> = {}): BuildRunRequest => ({
  tool: "cargo",
  real: "/usr/bin/cargo",
  cwd: "/workspace/proj-a",
  args: ["build"],
  env: { PATH: "/usr/bin", T3CODE_THREAD_ID: "thread-1" },
  ...overrides,
});

const runGit = Effect.fn("Test.runGit")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  const handle = yield* spawner.spawn(
    ChildProcess.make("git", [...identity, ...args], {
      cwd,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
  expect(yield* handle.exitCode).toBe(0);
}, Effect.scoped);

/** A rerun only joins a running build where git can tell that the code is unchanged. */
const makeGitCrate = Effect.fn("Test.makeGitCrate")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-git-crate-" });
  yield* fs.writeFileString(path.join(cwd, "Cargo.toml"), '[package]\nname = "a"\n[workspace]\n');
  yield* fs.writeFileString(path.join(cwd, "Cargo.lock"), "old lock");
  yield* fs.writeFileString(path.join(cwd, "main.rs"), "fn main() {}");
  yield* runGit(cwd, ["init"]);
  yield* runGit(cwd, ["add", "."]);
  yield* runGit(cwd, ["commit", "-m", "init"]);
  return {
    cwd,
    write: (file: string, text: string) =>
      fs
        .makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(cwd, file), text))),
  };
});

const makeQueueHarness = (
  config: BuildQueue.BuildQueueConfig = {},
  options: {
    readonly availableMemoryBytes?: number | undefined;
    readonly estimateStoreLayer?: Layer.Layer<
      BuildEstimateStore.BuildEstimateStore,
      never,
      FileSystem.FileSystem | Path.Path
    >;
    readonly queueStateStoreLayer?: Layer.Layer<
      QueueStateStore.QueueStateStore,
      never,
      FileSystem.FileSystem | Path.Path
    >;
    readonly terminateDelay?: Duration.Duration;
  } = {},
) => {
  const isolation = makeFakeIsolation({ terminateDelay: options.terminateDelay });
  const logStore = BuildLogStore.makeMemoryLogStore();
  const historyStore = BuildHistoryStore.makeMemoryHistoryStore();
  const estimateStore = BuildEstimateStore.makeMemoryEstimateStore();
  const queueStateStore = QueueStateStore.makeMemoryQueueStateStore();
  const systemMemory = SystemMemory.makeFakeSystemMemory(
    "availableMemoryBytes" in options ? options.availableMemoryBytes : 64 * GIB,
  );
  const layer = BuildQueue.layer(config).pipe(
    Layer.provide(isolation.layer),
    Layer.provide(logStore.layer),
    Layer.provide(historyStore.layer),
    Layer.provide(options.estimateStoreLayer ?? estimateStore.layer),
    Layer.provide(options.queueStateStoreLayer ?? queueStateStore.layer),
    Layer.provide(systemMemory.layer),
    Layer.provide(NodeServices.layer),
  );
  return {
    isolation,
    logStore,
    historyStore,
    estimateStore,
    queueStateStore,
    systemMemory,
    layer,
  };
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
          expect(c2.stderr()).toContain("build 1 is still running in this folder");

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
          expect(d2.stderr()).toContain("build 4 is still running in this folder");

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
        const crate = yield* makeGitCrate();
        const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const cDifferentTool = yield* makeRecordedCaller("c-tool");
          const cDifferentRequester = yield* makeRecordedCaller("c-req");

          const req = makeRequest({
            tool: "cargo",
            cwd: crate.cwd,
            args: ["build", "--release"],
            env: { PATH: "/usr/bin", T3CODE_THREAD_ID: "t1" },
          });
          const first = yield* queue.submit(req, c1.caller);
          expect(first).toEqual({ _tag: "queued", buildId: 1 });
          yield* harness.isolation.nextSpawn;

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
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops a person's build when their last terminal leaves, and frees its place", () =>
    Effect.gen(function* () {
      const crate = yield* makeGitCrate();
      const harness = makeQueueHarness({ maxConcurrent: 1 });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const env = { PATH: "/usr/bin" };
        const mine = makeRequest({ cwd: crate.cwd, env });
        const c1 = yield* makeRecordedCaller("c1");
        const c2 = yield* makeRecordedCaller("c2");
        const queued = yield* makeRecordedCaller("queued");
        const agent = yield* makeRecordedCaller("agent");

        yield* queue.submit(mine, c1.caller);
        const running = yield* harness.isolation.nextSpawn;
        expect(yield* queue.submit(mine, c2.caller)).toEqual({ _tag: "joined", buildId: 1 });
        yield* queue.submit(makeRequest({ cwd: "/workspace/b", env }), queued.caller);
        yield* queue.submit(makeRequest({ cwd: "/workspace/c" }), agent.caller);

        yield* queue.detachCaller(2, queued.caller);
        yield* queue.detachCaller(1, c1.caller);
        expect((yield* queue.snapshot).builds.map((b) => [b.id, b.state])).toEqual([
          [2, "stopped"],
          [1, "building"],
          [3, "waiting"],
        ]);

        yield* queue.detachCaller(1, c2.caller);
        expect(running.getTerminateCount()).toBe(1);
        expect((yield* harness.isolation.nextSpawn).input.buildId).toBe(3);
        yield* queue.shutdown;
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "gives a rerun its own build once the code or the settings changed, but not for what the build itself wrote",
    () =>
      Effect.gen(function* () {
        const crate = yield* makeGitCrate();
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const submit = Effect.fnUntraced(function* (env: Record<string, string> = {}) {
            const recorded = yield* makeRecordedCaller("rerun");
            const outcome = yield* queue.submit(
              makeRequest({
                cwd: crate.cwd,
                env: { PATH: "/usr/bin", T3CODE_THREAD_ID: "t1", ...env },
              }),
              recorded.caller,
            );
            return { outcome, stderr: recorded.stderr() };
          });

          expect((yield* submit()).outcome).toEqual({ _tag: "queued", buildId: 1 });
          const running = yield* harness.isolation.nextSpawn;

          // What cargo writes itself: its folder, and the lock file before it compiles.
          yield* crate.write("target/debug/a", "binary");
          yield* crate.write("Cargo.lock", "a newer lock file");
          running.emit("e", "   Compiling a v0.1.0\n");
          yield* TestClock.adjust(Duration.seconds(1));
          expect((yield* submit({ OLDPWD: "/elsewhere" })).outcome).toEqual({
            _tag: "joined",
            buildId: 1,
          });

          const flags = yield* submit({ RUSTFLAGS: "-Dsecret" });
          expect(flags.outcome).toEqual({ _tag: "queued", buildId: 2 });
          expect(flags.stderr).toContain("build 1: the build settings changed (RUSTFLAGS).");
          expect(flags.stderr).not.toContain("secret");

          yield* crate.write("main.rs", "fn main() { edited() }");
          const edited = yield* submit();
          expect(edited.outcome).toEqual({ _tag: "queued", buildId: 3 });
          expect(edited.stderr).toContain("the code changed since it started.");
          expect(edited.stderr).toContain("waiting: build 1 is still running in this folder.");

          // Build 3 hasn't started, so it will read whatever is there by then.
          yield* crate.write("main.rs", "fn main() { edited_again() }");
          expect((yield* submit()).outcome).toEqual({ _tag: "joined", buildId: 3 });
          yield* queue.shutdown;
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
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
    "stops a build with no output and no processor use for 20 minutes (exit 124), and admits waiting builds",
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

          // Quiet but computing: it gets another 20 minutes from the last time it did.
          harness.isolation.spawns[0]!.setCpuMs(60_000);
          yield* TestClock.adjust(Duration.minutes(20));
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);

          // A hung process that only wakes up now and then is stopped, and build 2 starts.
          harness.isolation.spawns[0]!.setCpuMs(60_100);
          yield* TestClock.adjust(Duration.minutes(1));
          expect(yield* c1.awaitExit).toBe(124);
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(1);
          expect(c1.stderr()).toContain(
            "[builds] stopped: no output and no processor use in 20 minutes.",
          );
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
    "a command nobody follows and one that needs too much memory don't keep the others out",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({}, { availableMemoryBytes: 20 * GIB });
        harness.systemMemory.setTotalBytes(60 * GIB);
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const abandoned = yield* makeRecordedCaller("abandoned");
          const greedy = yield* makeRecordedCaller("greedy");
          const small = yield* makeRecordedCaller("small");
          yield* queue.submit(makeRequest({ cwd: "/workspace/spin" }), abandoned.caller);
          yield* queue.detachCaller(1, abandoned.caller);
          yield* queue.submit(
            makeRequest({ tool: "tsc", minimumEstimateBytes: 4096 * GIB }),
            greedy.caller,
          );
          yield* queue.submit(
            makeRequest({ tool: "echo", minimumEstimateBytes: 1 * GIB }),
            small.caller,
          );
          expect(greedy.stderr()).toContain(
            "it asks for 4096.0 GB of memory; this computer can give builds at most 56.0 GB, so it counts as that.",
          );

          // It keeps newer builds out for 10 minutes, so its turn can come, then lets them by for 10.
          const started = () => harness.isolation.spawns.map((s) => s.input.buildId);
          // The abandoned one uses the processor all the time, so only its missing caller ends it.
          let minute = 0;
          const pass = Effect.fnUntraced(function* (minutes: number) {
            for (const end = minute + minutes; minute < end; minute += 1) {
              harness.isolation.spawns[0]!.setCpuMs((minute + 1) * 60_000);
              yield* TestClock.adjust(Duration.minutes(1));
            }
          });
          yield* pass(9);
          expect(started()).toEqual([1]);
          yield* pass(1);
          expect(started()).toEqual([1, 3]);
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* small.awaitExit).toBe(0);

          const next = yield* makeRecordedCaller("next");
          yield* pass(10);
          yield* queue.submit(
            makeRequest({ tool: "echo", minimumEstimateBytes: 1 * GIB }),
            next.caller,
          );
          expect(started()).toEqual([1, 3]);

          yield* pass(39);
          expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);
          yield* pass(1);
          expect((yield* queue.snapshot).builds.find((b) => b.id === 1)).toMatchObject({
            state: "stopped",
            why: "stopped: no command has followed it for 60 minutes.",
          });
          expect(started()).toContain(2);
          yield* queue.shutdown;
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("builds that don't fit take turns together, from when the first of them waits", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({}, { availableMemoryBytes: 20 * GIB });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const submit = Effect.fnUntraced(function* (tool: string, gigabytes: number) {
          const caller = yield* makeRecordedCaller(tool);
          yield* queue.submit(
            makeRequest({ tool, minimumEstimateBytes: gigabytes * GIB }),
            caller.caller,
          );
          return caller.caller;
        });
        const count = () => harness.isolation.spawns.length;
        yield* submit("long", 1);
        const first = yield* submit("big-1", 30);
        // Its own clock would start here, exactly one turn after the first one's.
        yield* TestClock.adjust(Duration.minutes(10));
        const second = yield* submit("big-2", 30);
        yield* submit("tiny-1", 1);
        expect(count()).toBe(2);

        // Nobody lacks memory any more, so the next one that does keeps newer ones out from the start.
        yield* TestClock.adjust(Duration.minutes(2));
        yield* queue.detachCaller(2, first);
        yield* queue.detachCaller(3, second);
        yield* submit("big-3", 30);
        yield* submit("tiny-2", 1);
        yield* TestClock.adjust(Duration.minutes(5));
        expect(count()).toBe(2);
        yield* TestClock.adjust(Duration.minutes(5));
        expect(count()).toBe(3);
        yield* queue.shutdown;
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("slows a build down to its slowest reader, unless that one is stuck", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness();
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const crate = yield* makeGitCrate();
        const request = makeRequest({ cwd: crate.cwd });
        const slow = yield* makeRecordedCaller("slow");
        const fast = yield* makeRecordedCaller("fast");
        yield* queue.submit(request, slow.caller);
        const build = yield* harness.isolation.nextSpawn;
        const awaitReaders = () => build.input.awaitReaders!() ?? Effect.void;

        // Alone it may take as long as it likes, as at the end of a pipe.
        slow.fallBehind(500_000);
        const alone = yield* Effect.forkChild(awaitReaders());
        yield* TestClock.adjust(Duration.minutes(10));
        expect(alone.pollUnsafe()).toBeUndefined();
        slow.fallBehind(0);
        yield* Fiber.join(alone);

        // With another reader, one that still takes a little is waited for, one that takes nothing isn't.
        expect((yield* queue.submit(request, fast.caller))._tag).toBe("joined");
        slow.fallBehind(500_000);
        const together = yield* Effect.forkChild(awaitReaders());
        yield* TestClock.adjust(Duration.seconds(50));
        slow.fallBehind(400_000);
        yield* TestClock.adjust(Duration.seconds(50));
        expect(slow.isDisconnected()).toBe(false);
        yield* TestClock.adjust(Duration.seconds(60));
        yield* Fiber.join(together);
        expect(slow.isDisconnected()).toBe(true);
        expect(fast.isDisconnected()).toBe(false);
        yield* build.complete(0);
        expect(yield* fast.awaitExit).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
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

  it.effect(
    "gates concurrent builds by free memory oldest-first without overtaking, emits one wait line, and re-checks on timer",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 2 }, { availableMemoryBytes: 11 * GIB });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;

          // Seed a small 1 GB learned estimate for /workspace/small so it would fit if overtaking were allowed.
          for (const peakBytes of [5 * GIB, 1 * GIB]) {
            const seedCaller = yield* makeRecordedCaller("seed");
            yield* queue.submit(makeRequest({ cwd: "/workspace/small" }), seedCaller.caller);
            harness.isolation.spawns.at(-1)!.setMemory({ currentBytes: peakBytes, peakBytes });
            yield* TestClock.adjust(Duration.seconds(10));
            yield* harness.isolation.spawns.at(-1)!.complete(0);
            expect(yield* seedCaller.awaitExit).toBe(0);
          }

          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");

          // maxConcurrent is 2, keepFree is 4 GB, MemAvailable is 11 GB -> 7 GB free for builds.
          // Build 3 starts (4 GB estimate, 0 current -> 3 GB free for builds left).
          yield* queue.submit(makeRequest({ cwd: "/workspace/heavy-1" }), c1.caller);
          // Build 4 needs 4 GB > 3 GB free -> waits for memory.
          yield* queue.submit(makeRequest({ cwd: "/workspace/heavy-2" }), c2.caller);
          // Build 5 only needs 1 GB (fits in 3 GB), but MUST NOT overtake older build 4 waiting for memory.
          yield* queue.submit(makeRequest({ cwd: "/workspace/small" }), c3.caller);

          expect(harness.isolation.spawns.slice(2).map((s) => s.input.buildId)).toEqual([3]);
          expect(c2.stderr()).toBe(
            "[builds] waiting: needs about 4.0 GB of memory, 3.0 GB is free for builds.\n",
          );
          expect(c3.stderr()).toBe("[builds] waiting: an older build goes first.\n");

          const snapMid = yield* queue.snapshot;
          expect(snapMid.maxConcurrent).toBe(2);
          expect(snapMid.freeForBuildsBytes).toBe(3 * GIB);
          expect(snapMid.builds.find((b) => b.id === 3)?.estimateBytes).toBe(4 * GIB);
          expect(snapMid.builds.find((b) => b.id === 4)?.why).toBe(
            "needs about 4.0 GB of memory, 3.0 GB is free for builds",
          );

          // Memory improves slightly (still short): 5s timer updates snapshot why without repeating the notice.
          harness.systemMemory.setAvailableBytes(Math.round(11.5 * GIB));
          yield* TestClock.adjust(Duration.seconds(5));
          expect(harness.isolation.spawns.slice(2).map((s) => s.input.buildId)).toEqual([3]);
          expect(c2.stderr().split("\n").filter(Boolean)).toHaveLength(1);
          expect((yield* queue.snapshot).builds.find((b) => b.id === 4)?.why).toBe(
            "needs about 4.0 GB of memory, 3.5 GB is free for builds",
          );

          // Build 3 allocates 2 GB (unallocated reserve drops to 2 GB) and MemAvailable is 10.5 GB ->
          // freeForBuilds = 10.5 - 4 - (4 - 2) = 4.5 GB >= 4 GB -> Build 4 starts on next 5s check.
          harness.isolation.spawns[2]!.setMemory({ currentBytes: 2 * GIB, peakBytes: 2 * GIB });
          harness.systemMemory.setAvailableBytes(Math.round(10.5 * GIB));
          yield* TestClock.adjust(Duration.seconds(5));
          expect(harness.isolation.spawns.slice(2).map((s) => s.input.buildId)).toEqual([3, 4]);
          expect(c2.stderr()).toContain("started after waiting");

          // Build 5 still waits behind concurrency cap of 2 until one finishes.
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns.slice(2).map((s) => s.input.buildId)).toEqual([3, 4, 5]);

          yield* harness.isolation.spawns[3]!.complete(0);
          yield* harness.isolation.spawns[4]!.complete(0);
          expect(yield* c2.awaitExit).toBe(0);
          expect(yield* c3.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "keeps working when the memory re-check wakes while a finishing build holds the queue",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness(
          {},
          { availableMemoryBytes: 11 * GIB, terminateDelay: Duration.seconds(10) },
        );
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          yield* queue.submit(makeRequest({ cwd: "/workspace/heavy-1" }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/heavy-2" }), c2.caller);
          expect(harness.isolation.spawns).toHaveLength(1);

          // Build 1's stop outlasts the 5 s re-check, which then waits for the queue.
          yield* harness.isolation.spawns[0]!.complete(0);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* TestClock.adjust(Duration.seconds(9));
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(2);
          expect((yield* queue.snapshot).builds.find((b) => b.id === 2)?.state).toBe("building");
          yield* harness.isolation.spawns[1]!.complete(0);
          yield* TestClock.adjust(Duration.seconds(10));
          expect(yield* c2.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "starts the oldest build when nothing is running, but waits 5 minutes for room when memory is nearly gone",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({}, { availableMemoryBytes: 2 * GIB });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");

          // MemAvailable (2 GB) < keepFree (4 GB) -> 0 GB free for builds. Build 1 would likely be killed,
          // so it waits, and starts with 2 GB to grow when that doesn't change.
          yield* queue.submit(makeRequest({ cwd: "/workspace/huge-1" }), c1.caller);
          yield* TestClock.adjust(Duration.minutes(4));
          expect(harness.isolation.spawns).toHaveLength(0);
          expect(c1.stderr()).toBe(
            "[builds] waiting: this computer has only 2.0 GB of memory left; builds start anyway after 5 minutes of that.\n",
          );
          yield* TestClock.adjust(Duration.minutes(1));
          expect(harness.isolation.totalLimits).toEqual([2 * GIB]);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1]);

          // Build 2 waits for memory while build 1 runs.
          yield* queue.submit(makeRequest({ cwd: "/workspace/huge-2" }), c2.caller);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1]);
          expect(c2.stderr()).toContain("needs about 4.0 GB of memory, 0.0 GB is free for builds.");

          // The wait counts for everyone: build 2 starts at once, although memory is as low as before.
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 2]);

          // Once there was enough memory, or nobody looked for a while, a new shortage is waited out again.
          harness.systemMemory.setAvailableBytes(3 * GIB);
          const c3 = yield* makeRecordedCaller("c3");
          yield* queue.submit(makeRequest({ cwd: "/workspace/huge-3" }), c3.caller);
          harness.systemMemory.setAvailableBytes(2 * GIB);
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(2);
          yield* TestClock.adjust(Duration.minutes(5));
          expect(harness.isolation.spawns).toHaveLength(3);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c3.awaitExit).toBe(0);
          yield* TestClock.adjust(Duration.minutes(6));
          const c4 = yield* makeRecordedCaller("c4");
          yield* queue.submit(makeRequest({ cwd: "/workspace/huge-4" }), c4.caller);
          expect(harness.isolation.spawns).toHaveLength(3);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "learns memory peaks with raise/lower rules, falls back to current sampling without memory.peak, ignores unmeasured runs, and persists across restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-estimates-" });
        const estimatesPath = path.join(dir, "estimates.json");

        const runSession = <A, E>(
          availableMemoryBytes: number,
          body: (
            harness: ReturnType<typeof makeQueueHarness>,
          ) => Effect.Effect<A, E, BuildQueue.BuildQueue>,
        ) => {
          const harness = makeQueueHarness(
            {},
            {
              availableMemoryBytes,
              estimateStoreLayer: BuildEstimateStore.layerFile({ estimatesPath }),
            },
          );
          return body(harness).pipe(Effect.provide(harness.layer));
        };

        yield* runSession(20 * GIB, (harness) =>
          Effect.gen(function* () {
            const queue = yield* BuildQueue.BuildQueue;

            // 1) First guess is 4 GB; a 60s full run peaking at 6 GB raises learned estimate to 6 GB.
            const c1 = yield* makeRecordedCaller("c1");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), c1.caller);
            harness.isolation.spawns[0]!.setMemory({ currentBytes: 3 * GIB, peakBytes: 6 * GIB });
            yield* TestClock.adjust(Duration.seconds(60));
            yield* harness.isolation.spawns[0]!.complete(0);
            expect(yield* c1.awaitExit).toBe(0);
            expect(harness.historyStore.entries[0]).toMatchObject({
              id: 1,
              estimateBytes: 4 * GIB,
              peakMemoryBytes: 6 * GIB,
            });

            // 2) Quick no-change run (2s < 30s, peak 400 MB, exit 0) must NOT lower the 6 GB estimate.
            const c2 = yield* makeRecordedCaller("c2");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), c2.caller);
            harness.isolation.spawns[1]!.setMemory({
              currentBytes: 400 * MIB,
              peakBytes: 400 * MIB,
            });
            yield* TestClock.adjust(Duration.seconds(2));
            yield* harness.isolation.spawns[1]!.complete(0);
            expect(yield* c2.awaitExit).toBe(0);
            expect(harness.historyStore.entries[1]?.estimateBytes).toBe(6 * GIB);

            // 3) Next full run STILL uses 6 GB (not lowered by quick run), and a long failed run (50s, 2 GB) does NOT lower it.
            const c3 = yield* makeRecordedCaller("c3");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), c3.caller);
            harness.isolation.spawns[2]!.setMemory({ currentBytes: 2 * GIB, peakBytes: 2 * GIB });
            yield* TestClock.adjust(Duration.seconds(50));
            yield* harness.isolation.spawns[2]!.complete(101);
            expect(yield* c3.awaitExit).toBe(101);
            expect(harness.historyStore.entries[2]?.estimateBytes).toBe(6 * GIB);

            // 4) Failed heavier run (10s, 7 GB) DOES raise the estimate to 7 GB and keeps the 60s full-run length.
            const c4 = yield* makeRecordedCaller("c4");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), c4.caller);
            harness.isolation.spawns[3]!.setMemory({ currentBytes: 7 * GIB, peakBytes: 7 * GIB });
            yield* TestClock.adjust(Duration.seconds(10));
            yield* harness.isolation.spawns[3]!.complete(101);
            expect(yield* c4.awaitExit).toBe(101);
            expect(harness.historyStore.entries[3]?.estimateBytes).toBe(6 * GIB);

            // 5) Unmeasured run (process-group fallback: readMemory returns undefined) does not change estimate or record peak.
            const c5 = yield* makeRecordedCaller("c5");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), c5.caller);
            yield* TestClock.adjust(Duration.seconds(20));
            yield* harness.isolation.spawns[4]!.complete(0);
            expect(yield* c5.awaitExit).toBe(0);
            expect(harness.historyStore.entries[4]?.estimateBytes).toBe(7 * GIB);
            expect(harness.historyStore.entries[4]?.peakMemoryBytes).toBeUndefined();

            // 6) Kernel without memory.peak: max of 1s-sampled memory.current is captured (5 GB > 1 GB, 2 GB).
            const c6 = yield* makeRecordedCaller("c6");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-sample" }), c6.caller);
            harness.isolation.spawns[5]!.setMemory({ currentBytes: 1 * GIB, peakBytes: undefined });
            yield* TestClock.adjust(Duration.seconds(1));
            harness.isolation.spawns[5]!.setMemory({ currentBytes: 5 * GIB, peakBytes: undefined });
            yield* TestClock.adjust(Duration.seconds(1));
            harness.isolation.spawns[5]!.setMemory({ currentBytes: 2 * GIB, peakBytes: undefined });
            yield* TestClock.adjust(Duration.seconds(1));
            yield* harness.isolation.spawns[5]!.complete(0);
            expect(yield* c6.awaitExit).toBe(0);
            expect(harness.historyStore.entries[5]?.peakMemoryBytes).toBe(5 * GIB);

            // 7) Full successful run (>= half of the 60s run, exit 0) with 100 MB peak lowers to the 256 MB floor.
            const c7 = yield* makeRecordedCaller("c7");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), c7.caller);
            harness.isolation.spawns[6]!.setMemory({
              currentBytes: 100 * MIB,
              peakBytes: 100 * MIB,
            });
            yield* TestClock.adjust(Duration.seconds(30));
            yield* harness.isolation.spawns[6]!.complete(0);
            expect(yield* c7.awaitExit).toBe(0);

            // 8) A first run below the 4 GB guess counts when cargo compiled, and not when it had nothing to do.
            for (const [cwd, output] of [
              ["/workspace/learn-small", "   Compiling small v0.1.0\n"],
              ["/workspace/learn-nothing", "    Finished `dev` profile\n"],
            ] as const) {
              const caller = yield* makeRecordedCaller(cwd);
              yield* queue.submit(makeRequest({ cwd }), caller.caller);
              const spawn = harness.isolation.spawns.at(-1)!;
              spawn.emit("e", output);
              spawn.setMemory({ currentBytes: 400 * MIB, peakBytes: undefined });
              yield* TestClock.adjust(Duration.seconds(2));
              yield* spawn.complete(0);
              expect(yield* caller.awaitExit).toBe(0);
            }
          }),
        );

        // Fresh queue instance loads persisted estimates from disk (256 MB floor for learn-a, 5 GB for learn-sample).
        yield* runSession(20 * GIB, (harness) =>
          Effect.gen(function* () {
            const queue = yield* BuildQueue.BuildQueue;
            const cA = yield* makeRecordedCaller("cA");
            const cS = yield* makeRecordedCaller("cS");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-a" }), cA.caller);
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-sample" }), cS.caller);

            const snap = yield* queue.snapshot;
            expect(snap.builds.find((b) => b.id === 1)?.estimateBytes).toBe(256 * MIB);
            expect(snap.builds.find((b) => b.id === 2)?.estimateBytes).toBe(5 * GIB);

            const small = yield* makeRecordedCaller("small");
            const nothing = yield* makeRecordedCaller("nothing");
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-small" }), small.caller);
            yield* queue.submit(makeRequest({ cwd: "/workspace/learn-nothing" }), nothing.caller);
            const next = (yield* queue.snapshot).builds;
            expect(next.find((b) => b.id === 3)?.estimateBytes).toBe(1 * GIB);
            expect(next.find((b) => b.id === 4)?.estimateBytes).toBe(4 * GIB);

            yield* harness.isolation.spawns[0]!.complete(0);
            yield* harness.isolation.spawns[1]!.complete(0);
            expect(yield* cA.awaitExit).toBe(0);
            expect(yield* cS.awaitExit).toBe(0);
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("moves the shared memory limit with what other programs leave free", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({}, { availableMemoryBytes: 20 * GIB });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const c1 = yield* makeRecordedCaller("c1");
        yield* queue.submit(makeRequest(), c1.caller);
        const limits = harness.isolation.totalLimits;
        expect(limits).toEqual([16 * GIB]);

        // Other programs took memory: the build keeps what it has and a little room, no more.
        harness.isolation.spawns[0]!.setMemory({ currentBytes: 10 * GIB, peakBytes: undefined });
        harness.systemMemory.setAvailableBytes(5 * GIB);
        yield* TestClock.adjust(Duration.seconds(1));
        expect(limits.at(-1)).toBe(12 * GIB);

        harness.systemMemory.setAvailableBytes(30 * GIB);
        yield* TestClock.adjust(Duration.seconds(1));
        expect(limits.at(-1)).toBe(36 * GIB);

        yield* harness.isolation.spawns[0]!.complete(0);
        yield* c1.awaitExit;
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "shares learned memory across git worktrees and clones while keeping subcommands and sub-projects distinct",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-git-id-" });

        // Repo with origin remote: main checkout + linked worktree + separate clone.
        const originRepo = path.join(root, "origin.git");
        const repoMain = path.join(root, "repo-main");
        const repoWt = path.join(root, "repo-wt");
        const repoClone = path.join(root, "repo-clone");
        yield* fs.makeDirectory(originRepo, { recursive: true });
        yield* runGit(originRepo, ["init", "--bare"]);
        yield* runGit(root, ["clone", originRepo, repoMain]);
        yield* fs.makeDirectory(path.join(repoMain, "crates", "a"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoMain, "crates", "b"), { recursive: true });
        yield* fs.writeFileString(
          path.join(repoMain, "crates", "a", "Cargo.toml"),
          '[package]\nname = "a"\n[workspace]\n',
        );
        yield* fs.writeFileString(
          path.join(repoMain, "crates", "b", "Cargo.toml"),
          '[package]\nname = "b"\n[workspace]\n',
        );
        yield* runGit(repoMain, ["add", "."]);
        yield* runGit(repoMain, ["commit", "-m", "init"]);
        yield* runGit(repoMain, ["push", "-u", "origin", "HEAD"]);
        yield* runGit(repoMain, ["worktree", "add", "-b", "wt-branch", repoWt]);
        yield* runGit(root, ["clone", originRepo, repoClone]);

        // Local repo without origin remote: main checkout + linked worktree share git common dir.
        const localRepo = path.join(root, "local-repo");
        const localWt = path.join(root, "local-wt");
        yield* fs.makeDirectory(localRepo, { recursive: true });
        yield* runGit(localRepo, ["init"]);
        yield* fs.writeFileString(
          path.join(localRepo, "Cargo.toml"),
          '[package]\nname = "local"\n[workspace]\n',
        );
        yield* runGit(localRepo, ["add", "."]);
        yield* runGit(localRepo, ["commit", "-m", "init"]);
        yield* runGit(localRepo, ["worktree", "add", "-b", "local-wt", localWt]);

        const harness = makeQueueHarness({}, { availableMemoryBytes: 32 * GIB });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;

          // Learn 6 GB for crates/a `cargo build` in main checkout.
          const c1 = yield* makeRecordedCaller("c1");
          yield* queue.submit(
            makeRequest({ cwd: path.join(repoMain, "crates", "a"), args: ["build"] }),
            c1.caller,
          );
          (yield* harness.isolation.nextSpawn).setMemory({
            currentBytes: 6 * GIB,
            peakBytes: 6 * GIB,
          });
          yield* TestClock.adjust(Duration.seconds(30));
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);

          // Worktree AND separate clone of crates/a `cargo build` start at 6 GB (not 4 GB).
          const cWt = yield* makeRecordedCaller("cWt");
          const cClone = yield* makeRecordedCaller("cClone");
          yield* queue.submit(
            makeRequest({ cwd: path.join(repoWt, "crates", "a"), args: ["build"] }),
            cWt.caller,
          );
          yield* queue.submit(
            makeRequest({ cwd: path.join(repoClone, "crates", "a"), args: ["build"] }),
            cClone.caller,
          );
          const snapShared = yield* queue.snapshot;
          expect(snapShared.builds.find((b) => b.id === 2)?.estimateBytes).toBe(6 * GIB);
          expect(snapShared.builds.find((b) => b.id === 3)?.estimateBytes).toBe(6 * GIB);
          yield* (yield* harness.isolation.nextSpawn).complete(0);
          yield* (yield* harness.isolation.nextSpawn).complete(0);
          expect(yield* cWt.awaitExit).toBe(0);
          expect(yield* cClone.awaitExit).toBe(0);

          // Different subcommand (`cargo test`) and different relative project (`crates/b`) stay at 4 GB.
          const cTest = yield* makeRecordedCaller("cTest");
          const cOther = yield* makeRecordedCaller("cOther");
          yield* queue.submit(
            makeRequest({ cwd: path.join(repoWt, "crates", "a"), args: ["test"] }),
            cTest.caller,
          );
          yield* queue.submit(
            makeRequest({ cwd: path.join(repoWt, "crates", "b"), args: ["build"] }),
            cOther.caller,
          );
          const snapDistinct = yield* queue.snapshot;
          expect(snapDistinct.builds.find((b) => b.id === 4)?.estimateBytes).toBe(4 * GIB);
          expect(snapDistinct.builds.find((b) => b.id === 5)?.estimateBytes).toBe(4 * GIB);
          yield* (yield* harness.isolation.nextSpawn).complete(0);
          yield* (yield* harness.isolation.nextSpawn).complete(0);
          expect(yield* cTest.awaitExit).toBe(0);
          expect(yield* cOther.awaitExit).toBe(0);

          // Local repo without origin: worktree shares estimate via canonical git common dir.
          const cLocal1 = yield* makeRecordedCaller("cLocal1");
          yield* queue.submit(makeRequest({ cwd: localRepo, args: ["build"] }), cLocal1.caller);
          (yield* harness.isolation.nextSpawn).setMemory({
            currentBytes: 7 * GIB,
            peakBytes: 7 * GIB,
          });
          yield* TestClock.adjust(Duration.seconds(20));
          yield* harness.isolation.spawns[5]!.complete(0);
          expect(yield* cLocal1.awaitExit).toBe(0);

          const cLocalWt = yield* makeRecordedCaller("cLocalWt");
          yield* queue.submit(makeRequest({ cwd: localWt, args: ["build"] }), cLocalWt.caller);
          expect((yield* queue.snapshot).builds.find((b) => b.id === 7)?.estimateBytes).toBe(
            7 * GIB,
          );
          yield* (yield* harness.isolation.nextSpawn).complete(0);
          expect(yield* cLocalWt.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prevents overlapping folders across nested crates, relative paths, symlinks, trailing slashes, .cargo/config.toml, and dotnet -o",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-folders-" });

        // Nested standalone crate inside an outer project folder.
        const outer = path.join(root, "outer");
        const nested = path.join(outer, "nested");
        const unrelated = path.join(root, "outer-2");
        yield* fs.makeDirectory(nested, { recursive: true });
        yield* fs.makeDirectory(unrelated, { recursive: true });
        yield* fs.writeFileString(path.join(outer, "Cargo.toml"), '[package]\nname="outer"\n');
        yield* fs.writeFileString(
          path.join(nested, "Cargo.toml"),
          '[package]\nname="nested"\n[workspace]\n',
        );
        yield* fs.writeFileString(
          path.join(unrelated, "Cargo.toml"),
          '[package]\nname="unrelated"\n',
        );

        // Two separate projects sharing a target dir via --target-dir, symlink, CARGO_TARGET_DIR, and .cargo/config.toml.
        const projA = path.join(root, "proj-a");
        const projB = path.join(root, "proj-b");
        const projCfg = path.join(root, "proj-cfg");
        const cfgSub = path.join(projCfg, "sub");
        const symRoot = path.join(root, "sym-root");
        yield* fs.makeDirectory(projA, { recursive: true });
        yield* fs.makeDirectory(projB, { recursive: true });
        yield* fs.makeDirectory(path.join(projCfg, ".cargo"), { recursive: true });
        yield* fs.makeDirectory(cfgSub, { recursive: true });
        yield* fs.symlink(root, symRoot);
        yield* fs.writeFileString(path.join(projA, "Cargo.toml"), '[package]\nname="a"\n');
        yield* fs.writeFileString(path.join(projB, "Cargo.toml"), '[package]\nname="b"\n');
        yield* fs.writeFileString(path.join(projCfg, "Cargo.toml"), '[package]\nname="cfg"\n');
        yield* fs.writeFileString(
          path.join(projCfg, ".cargo", "config.toml"),
          '[build]\ntarget-dir = "../shared-target"\n',
        );

        // Dotnet projects sharing an --output/-o folder through a symlink.
        const dotA = path.join(root, "dot-a");
        const dotB = path.join(root, "dot-b");
        yield* fs.makeDirectory(dotA, { recursive: true });
        yield* fs.makeDirectory(dotB, { recursive: true });
        yield* fs.writeFileString(path.join(dotA, "A.csproj"), "<Project />");
        yield* fs.writeFileString(path.join(dotB, "B.csproj"), "<Project />");

        const harness = makeQueueHarness({ maxConcurrent: 2 }, { availableMemoryBytes: 64 * GIB });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;

          // 1) Outer project and nested standalone crate conflict; sibling `outer-2` does NOT conflict and passes ahead.
          const cOuter = yield* makeRecordedCaller("cOuter");
          const cNested = yield* makeRecordedCaller("cNested");
          const cUnrelated = yield* makeRecordedCaller("cUnrelated");
          yield* queue.submit(makeRequest({ cwd: outer }), cOuter.caller);
          yield* queue.submit(makeRequest({ cwd: `${nested}/` }), cNested.caller);
          yield* queue.submit(makeRequest({ cwd: unrelated }), cUnrelated.caller);

          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3]);
          expect(cNested.stderr()).toContain("build 1 is still running in this folder.");
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* cOuter.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 3, 2]);
          yield* harness.isolation.spawns[1]!.complete(0);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* cUnrelated.awaitExit).toBe(0);
          expect(yield* cNested.awaitExit).toBe(0);

          // 2) Shared cargo target dir via relative --target-dir/, symlink CARGO_TARGET_DIR, and .cargo/config.toml.
          const cA = yield* makeRecordedCaller("cA");
          const cB = yield* makeRecordedCaller("cB");
          const cCfg = yield* makeRecordedCaller("cCfg");
          yield* queue.submit(
            makeRequest({ cwd: projA, args: ["build", "--target-dir", "../shared-target/"] }),
            cA.caller,
          );
          yield* queue.submit(
            makeRequest({
              cwd: projB,
              env: { PATH: "/usr/bin", CARGO_TARGET_DIR: path.join(symRoot, "shared-target") },
            }),
            cB.caller,
          );
          yield* queue.submit(makeRequest({ cwd: cfgSub, args: ["build"] }), cCfg.caller);

          expect(harness.isolation.spawns.slice(3).map((s) => s.input.buildId)).toEqual([4]);
          expect(cB.stderr()).toContain("build 4 is still running in this folder.");
          expect(cCfg.stderr()).toContain("build 4 is still running in this folder.");

          yield* harness.isolation.spawns[3]!.complete(0);
          expect(yield* cA.awaitExit).toBe(0);
          expect(harness.isolation.spawns.slice(3).map((s) => s.input.buildId)).toEqual([4, 5]);
          yield* harness.isolation.spawns[4]!.complete(0);
          expect(yield* cB.awaitExit).toBe(0);
          expect(harness.isolation.spawns.slice(3).map((s) => s.input.buildId)).toEqual([4, 5, 6]);
          yield* harness.isolation.spawns[5]!.complete(0);
          expect(yield* cCfg.awaitExit).toBe(0);

          // 3) Dotnet projects sharing -o / --output through symlink + trailing slash serialize.
          const dA = yield* makeRecordedCaller("dA");
          const dB = yield* makeRecordedCaller("dB");
          yield* queue.submit(
            makeRequest({
              tool: "dotnet",
              real: "/usr/bin/dotnet",
              cwd: dotA,
              args: ["build", "-o", "../dot-out/"],
            }),
            dA.caller,
          );
          yield* queue.submit(
            makeRequest({
              tool: "dotnet",
              real: "/usr/bin/dotnet",
              cwd: dotB,
              args: ["build", `--output=${path.join(symRoot, "dot-out")}`],
            }),
            dB.caller,
          );
          expect(harness.isolation.spawns.slice(6).map((s) => s.input.buildId)).toEqual([7]);
          expect(dB.stderr()).toContain("build 7 is still running in this folder.");
          yield* harness.isolation.spawns[6]!.complete(0);
          expect(yield* dA.awaitExit).toBe(0);
          expect(harness.isolation.spawns.slice(6).map((s) => s.input.buildId)).toEqual([7, 8]);
          yield* harness.isolation.spawns[7]!.complete(0);
          expect(yield* dB.awaitExit).toBe(0);

          const sibling = path.join(outer, "newer");
          yield* fs.makeDirectory(sibling);
          yield* fs.writeFileString(
            path.join(sibling, "Cargo.toml"),
            '[package]\nname="newer"\n[workspace]\n',
          );

          // 4) A build that needs the whole project isn't passed by newer builds of its parts. A program
          // that takes no folder is, and older clients still read it.
          const callers = yield* Effect.forEach(["part", "whole", "newer", "other"], (id) =>
            makeRecordedCaller(id),
          );
          const [part, whole, newer, other] = callers as [
            RecordedCaller,
            RecordedCaller,
            RecordedCaller,
            RecordedCaller,
          ];
          yield* queue.submit(makeRequest({ cwd: nested }), part.caller);
          yield* queue.submit(makeRequest({ cwd: outer }), whole.caller);
          yield* queue.submit(makeRequest({ cwd: sibling }), newer.caller);
          yield* queue.submit(
            makeRequest({
              tool: "ng",
              cwd: outer,
              name: "web",
              minimumEstimateBytes: 7 * GIB,
            }),
            other.caller,
          );
          const started = () => harness.isolation.spawns.slice(8).map((s) => s.input.buildId);
          expect(started()).toEqual([9, 12]);
          expect((yield* queue.snapshot).builds.find((b) => b.id === 12)).toMatchObject({
            tool: "cargo",
            command: "web: ng build",
            estimateBytes: 7 * GIB,
          });
          yield* harness.isolation.spawns[9]!.complete(0);
          yield* other.awaitExit;
          expect(started()).toEqual([9, 12]);
          expect(newer.stderr()).toContain("waiting: build 10 asked for this folder first.");
          yield* harness.isolation.spawns[8]!.complete(0);
          yield* part.awaitExit;
          expect(started()).toEqual([9, 12, 10]);
          yield* harness.isolation.spawns[10]!.complete(0);
          yield* whole.awaitExit;
          expect(started()).toEqual([9, 12, 10, 11]);
          yield* harness.isolation.spawns[11]!.complete(0);
          yield* newer.awaitExit;
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "off mode bypasses waiting and new builds with empty reason, lets running builds finish and rejoin, and drops abandoned waiters",
    () =>
      Effect.gen(function* () {
        const crate = yield* makeGitCrate();
        const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c1Rejoin = yield* makeRecordedCaller("c1-rejoin");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");
          const c4 = yield* makeRecordedCaller("c4");
          const c5 = yield* makeRecordedCaller("c5");

          yield* queue.submit(makeRequest({ cwd: crate.cwd }), c1.caller);
          yield* harness.isolation.nextSpawn;
          yield* queue.submit(makeRequest({ cwd: "/workspace/off-2" }), c2.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/off-3" }), c3.caller);
          yield* queue.detachCaller(3, c3.caller);
          expect(harness.isolation.spawns).toHaveLength(1);

          const offSnap = yield* queue.setMode({ mode: "off" });
          expect(offSnap.mode).toBe("off");
          expect(offSnap.reason).toBeUndefined();
          expect(offSnap.drainRemaining).toBe(0);
          expect(c2.bypasses).toEqual([""]);
          expect(c3.bypasses).toEqual([]);
          expect(harness.logStore.isClosed(2)).toBe(true);
          expect(harness.logStore.isClosed(3)).toBe(true);
          expect(
            harness.historyStore.entries.map((entry) => [entry.id, entry.state, entry.exitCode]),
          ).toEqual([
            [2, "stopped", 75],
            [3, "stopped", 75],
          ]);

          // New request while off gets empty-reason bypass without spawning.
          const bypassWhileRunning = yield* queue.submit(
            makeRequest({ cwd: "/workspace/off-new" }),
            c4.caller,
          );
          expect(bypassWhileRunning).toEqual({ _tag: "bypassed" });
          expect(c4.bypasses).toEqual([""]);
          expect(harness.isolation.spawns).toHaveLength(1);

          // Rejoin of an already-running build still attaches while off.
          yield* queue.detachCaller(1, c1.caller);
          harness.isolation.spawns[0]!.emit("o", "still running\n");
          const joined = yield* queue.submit(makeRequest({ cwd: crate.cwd }), c1Rejoin.caller);
          expect(joined).toEqual({ _tag: "joined", buildId: 1 });
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1Rejoin.awaitExit).toBe(0);
          expect(c1Rejoin.stdout()).toBe("still running\n");

          // Idle off bypasses cleanly, and turning back on resumes queueing.
          const idleBypass = yield* queue.submit(
            makeRequest({ cwd: "/workspace/off-idle" }),
            c5.caller,
          );
          expect(idleBypass).toEqual({ _tag: "bypassed" });
          expect(c5.bypasses).toEqual([""]);

          const onSnap = yield* queue.setMode({ mode: "running" });
          expect(onSnap.mode).toBe("running");
          const c6 = yield* makeRecordedCaller("c6");
          const queued = yield* queue.submit(
            makeRequest({ cwd: "/workspace/on-again" }),
            c6.caller,
          );
          expect(queued).toEqual({ _tag: "queued", buildId: 4 });
          expect(harness.isolation.spawns).toHaveLength(2);
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c6.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "paused mode holds waiting builds with one notice per caller, honors default and updated reasons, expires abandoned builds, and resumes FIFO",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1, rejoinTimeoutMs: 5_000 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");
          const c3Rejoin = yield* makeRecordedCaller("c3-rejoin");
          const c4 = yield* makeRecordedCaller("c4");

          yield* queue.submit(makeRequest({ cwd: "/workspace/p1" }), c1.caller);
          // c2 is already waiting before the pause starts.
          yield* queue.submit(makeRequest({ cwd: "/workspace/p2" }), c2.caller);
          const pausedSnap = yield* queue.setMode({
            mode: "paused",
            reason: "releasing and restarting",
          });
          expect(pausedSnap.mode).toBe("paused");
          expect(pausedSnap.reason).toBe("releasing and restarting");
          expect(pausedSnap.drainRemaining).toBe(0);

          const heldLine =
            "[builds] builds are held: releasing and restarting. Wait here, or come back later and run the same command again.\n";
          expect(c2.stderr()).toContain(heldLine);
          expect(c2.stderr().match(/builds are held/g)).toHaveLength(1);

          // Builds arriving while paused wait with one held line and no normal waiting line.
          yield* queue.submit(makeRequest({ cwd: "/workspace/p3" }), c3.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/p4" }), c4.caller);
          expect(harness.isolation.spawns).toHaveLength(1);
          expect(c3.stderr()).toBe(heldLine);
          expect(c3.stderr()).not.toContain("waiting:");

          // Updating the reason updates the snapshot without repeating the held line.
          const updatedSnap = yield* queue.setMode({
            mode: "paused",
            reason: "still deploying",
          });
          expect(updatedSnap.reason).toBe("still deploying");
          expect(c2.stderr().match(/builds are held/g)).toHaveLength(1);
          expect(c3.stderr()).toBe(heldLine);

          // Running build finishes; held builds stay held without extra held or waiting lines.
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(1);
          expect(c3.stderr()).toBe(heldLine);

          // Rejoining caller during hold gets one held line; abandoned held build expires.
          yield* queue.detachCaller(3, c3.caller);
          yield* queue.detachCaller(4, c4.caller);
          yield* TestClock.adjust(Duration.seconds(2));
          const rejoined3 = yield* queue.submit(
            makeRequest({ cwd: "/workspace/p3" }),
            c3Rejoin.caller,
          );
          expect(rejoined3).toEqual({ _tag: "joined", buildId: 3 });
          expect(c3Rejoin.stderr()).toContain(
            "[builds] builds are held: still deploying. Wait here, or come back later and run the same command again.",
          );
          expect(c3Rejoin.stderr().match(/builds are held/g)).toHaveLength(1);

          yield* TestClock.adjust(Duration.seconds(4));
          const afterExpire = yield* queue.snapshot;
          expect(afterExpire.builds.find((b) => b.id === 4)?.state).toBe("stopped");

          // Pause without a reason uses the default held line for new callers.
          yield* queue.setMode({ mode: "paused" });
          const c5 = yield* makeRecordedCaller("c5");
          yield* queue.submit(makeRequest({ cwd: "/workspace/p5" }), c5.caller);
          expect(c5.stderr()).toBe(
            "[builds] builds are held for now. Wait here, or try again later.\n",
          );
          expect(c2.stderr().match(/builds are held/g)).toHaveLength(1);

          // Resuming admits held builds in FIFO order with the normal started-after-waiting notice.
          yield* TestClock.adjust(Duration.seconds(3));
          const resumedSnap = yield* queue.setMode({ mode: "running" });
          expect(resumedSnap.mode).toBe("running");
          expect(resumedSnap.reason).toBeUndefined();
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 2]);
          expect(c2.stderr()).toContain("started after waiting");

          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 2, 3]);

          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c3Rejoin.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 2, 3, 5]);

          yield* harness.isolation.spawns[3]!.complete(0);
          expect(yield* c5.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "draining finishes running and waiting builds in order, holds newer builds, and switches to paused when empty",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;

          // Draining an empty queue immediately enters paused with the same reason.
          const emptyDrain = yield* queue.setMode({ mode: "draining", reason: "maintenance" });
          expect(emptyDrain.mode).toBe("paused");
          expect(emptyDrain.reason).toBe("maintenance");
          expect(emptyDrain.drainRemaining).toBe(0);

          yield* queue.setMode({ mode: "running" });

          const c1 = yield* makeRecordedCaller("c1");
          const c2 = yield* makeRecordedCaller("c2");
          const c3 = yield* makeRecordedCaller("c3");

          yield* queue.submit(makeRequest({ cwd: "/workspace/d1" }), c1.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/d2" }), c2.caller);
          expect(harness.isolation.spawns).toHaveLength(1);

          const drainSnap = yield* queue.setMode({
            mode: "draining",
            reason: "releasing and restarting",
          });
          expect(drainSnap.mode).toBe("draining");
          expect(drainSnap.reason).toBe("releasing and restarting");
          expect(drainSnap.drainRemaining).toBe(2);

          // Third build arriving during drain is held and gets one held notice.
          yield* queue.submit(makeRequest({ cwd: "/workspace/d3" }), c3.caller);
          const heldLine =
            "[builds] builds are held: releasing and restarting. Wait here, or come back later and run the same command again.\n";
          expect(c3.stderr()).toBe(heldLine);
          expect((yield* queue.snapshot).drainRemaining).toBe(2);

          // Build 1 finishes -> build 2 starts as part of the drain; build 3 stays held.
          yield* harness.isolation.spawns[0]!.complete(0);
          expect(yield* c1.awaitExit).toBe(0);
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 2]);
          const midDrain = yield* queue.snapshot;
          expect(midDrain.mode).toBe("draining");
          expect(midDrain.drainRemaining).toBe(1);

          // Build 2 finishes -> drain is complete, mode becomes paused keeping reason, build 3 still waits without repeat notice.
          yield* harness.isolation.spawns[1]!.complete(0);
          expect(yield* c2.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(2);
          const doneDrain = yield* queue.snapshot;
          expect(doneDrain.mode).toBe("paused");
          expect(doneDrain.reason).toBe("releasing and restarting");
          expect(doneDrain.drainRemaining).toBe(0);
          expect(c3.stderr()).toBe(heldLine);

          yield* queue.setMode({ mode: "running" });
          expect(harness.isolation.spawns.map((s) => s.input.buildId)).toEqual([1, 2, 3]);

          // Draining from paused lets the running build finish but keeps held builds held.
          const c4 = yield* makeRecordedCaller("c4");
          yield* queue.submit(makeRequest({ cwd: "/workspace/d4" }), c4.caller);
          yield* queue.setMode({ mode: "paused", reason: "release" });
          expect(
            (yield* queue.setMode({ mode: "draining", reason: "release" })).drainRemaining,
          ).toBe(1);
          yield* harness.isolation.spawns[2]!.complete(0);
          expect(yield* c3.awaitExit).toBe(0);
          expect(harness.isolation.spawns).toHaveLength(3);
          expect((yield* queue.snapshot).mode).toBe("paused");

          yield* queue.setMode({ mode: "running" });
          yield* harness.isolation.spawns[3]!.complete(0);
          expect(yield* c4.awaitExit).toBe(0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("says when a mode change could not be saved", () =>
    Effect.gen(function* () {
      const failingStore = QueueStateStore.QueueStateStore.of({
        load: Effect.succeed({ mode: "running", reason: undefined, changedAt: undefined }),
        save: () =>
          Effect.fail(
            new QueueStateStore.QueueStateWriteError({ statePath: "/read-only", cause: "EROFS" }),
          ),
      });
      const harness = makeQueueHarness(
        {},
        { queueStateStoreLayer: Layer.succeed(QueueStateStore.QueueStateStore, failingStore) },
      );
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        expect((yield* queue.snapshot).modeSaved).toBe(true);
        const paused = yield* queue.setMode({ mode: "paused", reason: "restart" });
        expect(paused.mode).toBe("paused");
        expect(paused.modeSaved).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "persists queue mode and reason across restarts, loads draining as paused, and falls back to running on corrupt state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-qstate-" });
        const statePath = path.join(dir, "queue-state.json");

        // 1) Paused with reason survives restart (trimmed, single line, capped at 300 chars).
        const first = makeQueueHarness(
          { maxConcurrent: 1 },
          { queueStateStoreLayer: QueueStateStore.layerFile({ statePath }) },
        );
        const savedSnap = yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const overlong = yield* queue.setMode({
            mode: "paused",
            reason: `  ${"x".repeat(350)}  `,
          });
          expect(overlong.reason).toHaveLength(300);
          return yield* queue.setMode({
            mode: "paused",
            reason: "  releasing\nand restarting  ",
          });
        }).pipe(Effect.provide(first.layer));
        expect(savedSnap.mode).toBe("paused");
        expect(savedSnap.reason).toBe("releasing and restarting");
        expect(savedSnap.changedAt).toEqual(expect.any(Number));

        const restarted = makeQueueHarness(
          { maxConcurrent: 1 },
          { queueStateStoreLayer: QueueStateStore.layerFile({ statePath }) },
        );
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const snap = yield* queue.snapshot;
          expect(snap.mode).toBe("paused");
          expect(snap.reason).toBe("releasing and restarting");
          expect(snap.changedAt).toBe(savedSnap.changedAt);

          // 2) Switch to draining while a build is active, then restart -> loads as paused with same reason.
          yield* queue.setMode({ mode: "running" });
          const c1 = yield* makeRecordedCaller("c1");
          yield* queue.submit(makeRequest({ cwd: "/workspace/restart-drain" }), c1.caller);
          const drainingSnap = yield* queue.setMode({
            mode: "draining",
            reason: "rebooting host",
          });
          expect(drainingSnap.mode).toBe("draining");
          yield* queue.shutdown;
        }).pipe(Effect.provide(restarted.layer));

        const afterDrainRestart = makeQueueHarness(
          { maxConcurrent: 1 },
          { queueStateStoreLayer: QueueStateStore.layerFile({ statePath }) },
        );
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const snap = yield* queue.snapshot;
          expect(snap.mode).toBe("paused");
          expect(snap.reason).toBe("rebooting host");
          expect(snap.drainRemaining).toBe(0);
        }).pipe(Effect.provide(afterDrainRestart.layer));

        // 3) Corrupt queue-state.json falls back to running with one warning.
        yield* fs.writeFileString(statePath, "{corrupt json");
        const warnings: Array<string> = [];
        const captureLogger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(String(message));
          }
        });
        const afterCorrupt = makeQueueHarness(
          { maxConcurrent: 1 },
          { queueStateStoreLayer: QueueStateStore.layerFile({ statePath }) },
        );
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          const snap = yield* queue.snapshot;
          expect(snap.mode).toBe("running");
          expect(snap.reason).toBeUndefined();
        }).pipe(Effect.provide(Layer.provide(afterCorrupt.layer, Logger.layer([captureLogger]))));
        expect(warnings).toHaveLength(1);
      }).pipe(Effect.provide(NodeServices.layer)),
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

  it.effect(
    "restarts cleanly on periodic check when idle after executable replacement and refuses new work",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          let replaced = false;
          const restartFiber = yield* awaitExecutableUpdateRestart({
            queue,
            isExecutableReplaced: Effect.sync(() => replaced),
            checkInterval: Duration.seconds(60),
          }).pipe(Effect.forkScoped);

          // Periodic tick while unchanged leaves the queue open.
          yield* TestClock.adjust(Duration.seconds(60));
          expect(restartFiber.pollUnsafe()).toBeUndefined();

          // Binary replaced while idle: next periodic tick closes the queue under its lock and exits.
          replaced = true;
          yield* TestClock.adjust(Duration.seconds(60));
          yield* Fiber.join(restartFiber);

          const lateCaller = yield* makeRecordedCaller("late");
          const lateOutcome = yield* queue.submit(makeRequest(), lateCaller.caller);
          expect(lateOutcome).toEqual({ _tag: "bypassed" });
          expect(lateCaller.bypasses).toEqual(["the build service is closing"]);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "restarts for an update once running builds end, and hands waiting ones on in their old order",
    () =>
      Effect.gen(function* () {
        const harness = makeQueueHarness({ maxConcurrent: 1 });
        yield* Effect.gen(function* () {
          const queue = yield* BuildQueue.BuildQueue;
          let replaced = false;
          const restartFiber = yield* awaitExecutableUpdateRestart({
            queue,
            isExecutableReplaced: Effect.sync(() => replaced),
            checkInterval: Duration.seconds(60),
          }).pipe(Effect.forkScoped);

          const first = yield* makeRecordedCaller("first");
          const second = yield* makeRecordedCaller("second");
          const third = yield* makeRecordedCaller("third");
          yield* queue.submit(makeRequest({ cwd: "/workspace/proj-a" }), first.caller);
          yield* queue.submit(makeRequest({ cwd: "/workspace/proj-b" }), second.caller);
          yield* queue.submit(
            makeRequest({ cwd: "/workspace/proj-c", reconnects: true }),
            third.caller,
          );
          expect(harness.isolation.spawns).toHaveLength(1);

          // Executable is replaced while build 1 is running and build 2 is waiting.
          replaced = true;
          yield* TestClock.adjust(Duration.seconds(60));
          expect(restartFiber.pollUnsafe()).toBeUndefined();

          expect(third.stderr()).toContain("the build queue is being updated");

          // The stand-in of build 2 is older and can't connect again, so its build still runs here.
          yield* harness.isolation.spawns[0]!.complete(0);
          yield* first.awaitExit;
          expect(harness.isolation.spawns).toHaveLength(2);
          expect(restartFiber.pollUnsafe()).toBeUndefined();

          // Then the queue closes at once, although build 3 waits.
          yield* harness.isolation.spawns[1]!.complete(0);
          yield* second.awaitExit;
          yield* Fiber.join(restartFiber);
          yield* queue.shutdown;
          expect(harness.isolation.spawns).toHaveLength(2);
          expect(third.retries).toEqual([0]);
          expect(third.bypasses).toEqual([]);
          expect(harness.historyStore.entries.map((e) => e.id)).toEqual([1, 2]);

          const lateCaller = yield* makeRecordedCaller("after-idle");
          yield* queue.submit(makeRequest({ reconnects: true }), lateCaller.caller);
          expect(lateCaller.retries).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect("an update holds new builds for 15 minutes, then leaves them alone for an hour", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness();
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const restartFiber = yield* awaitExecutableUpdateRestart({
          queue,
          isExecutableReplaced: Effect.succeed(true),
          checkInterval: Duration.seconds(60),
        }).pipe(Effect.forkScoped);
        const submit = Effect.fnUntraced(function* (cwd: string) {
          const caller = yield* makeRecordedCaller(cwd);
          yield* queue.submit(makeRequest({ cwd, reconnects: true }), caller.caller);
          return caller;
        });
        const started = () => harness.isolation.spawns.map((s) => s.input.cwd);
        // Uses the processor throughout, like a long test.
        let cpuMs = 0;
        const pass = Effect.fnUntraced(function* (minutes: number) {
          for (let minute = 0; minute < minutes; minute += 1) {
            cpuMs += 60_000;
            for (const spawn of harness.isolation.spawns) spawn.setCpuMs(cpuMs);
            yield* TestClock.adjust(Duration.minutes(1));
          }
        });

        yield* submit("/long");
        yield* pass(1);
        yield* submit("/a");
        yield* pass(14);
        expect(started()).toEqual(["/long"]);
        yield* pass(1);
        expect(started()).toEqual(["/long", "/a"]);
        yield* pass(58);
        yield* submit("/b");
        expect(started()).toEqual(["/long", "/a", "/b"]);
        yield* pass(2);
        const c = yield* submit("/c");
        expect(started()).toEqual(["/long", "/a", "/b"]);
        expect(restartFiber.pollUnsafe()).toBeUndefined();

        for (const spawn of harness.isolation.spawns) yield* spawn.complete(0);
        yield* Fiber.join(restartFiber);
        yield* queue.shutdown;
        expect(c.retries).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("after a restart the oldest command starts first, whoever comes back first", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness({ maxConcurrent: 1, settleMs: 2_000 });
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        yield* TestClock.adjust(Duration.seconds(1));
        for (const [cwd, askedAt] of [
          ["/workspace/b", 200],
          ["/workspace/a", 100],
          ["/workspace/new", undefined],
        ] as const) {
          const caller = yield* makeRecordedCaller(cwd);
          yield* queue.submit(
            makeRequest({ cwd, ...(askedAt === undefined ? {} : { askedAt }) }),
            caller.caller,
          );
        }
        expect(harness.isolation.spawns).toHaveLength(0);
        yield* TestClock.adjust(Duration.seconds(1));
        for (const index of [0, 1, 2]) {
          const build = harness.isolation.spawns[index]!;
          yield* build.complete(0);
          yield* TestClock.adjust(Duration.millis(1));
        }
        expect(harness.isolation.spawns.map((s) => s.input.cwd)).toEqual([
          "/workspace/a",
          "/workspace/b",
          "/workspace/new",
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("lets whoever asked for a build stop it, and nobody else", () =>
    Effect.gen(function* () {
      const harness = makeQueueHarness();
      yield* Effect.gen(function* () {
        const queue = yield* BuildQueue.BuildQueue;
        const caller = yield* makeRecordedCaller("mine");
        yield* queue.submit(makeRequest(), caller.caller);
        const refused = yield* Effect.flip(queue.stopBuild(1, { requester: "thread-2" }));
        expect(refused._tag).toBe("BuildNotYoursError");
        expect(harness.isolation.spawns[0]!.getTerminateCount()).toBe(0);
        yield* queue.stopBuild(1, { requester: "thread-1" });
        expect(yield* caller.awaitExit).toBe(130);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "detects executable replacement by inode change and Linux (deleted) self link, ignoring bare deletion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-build-self-restart-" });
        const binaryPath = path.join(dir, "t3");
        const stagedPath = path.join(dir, "t3.next");
        const fakeSelfExe = path.join(dir, "self-exe");

        yield* fs.writeFileString(binaryPath, "v1");
        yield* fs.symlink(binaryPath, fakeSelfExe);

        const isReplaced = yield* makeExecutableReplacementDetector({
          selfExePath: fakeSelfExe,
          executablePath: binaryPath,
        });
        expect(yield* isReplaced).toBe(false);

        // Atomic swap to a new inode is detected.
        yield* fs.writeFileString(stagedPath, "v2");
        yield* fs.rename(stagedPath, binaryPath);
        expect(yield* isReplaced).toBe(true);

        // Deleting the binary without a replacement returns false so systemd does not crash-loop.
        yield* fs.remove(binaryPath);
        expect(yield* isReplaced).toBe(false);

        // Recreating a file at binaryPath with a Linux " (deleted)" self-exe symlink is detected.
        yield* fs.writeFileString(binaryPath, "v3");
        const deletedLink = path.join(dir, "deleted-self-exe");
        yield* fs.symlink(`${binaryPath} (deleted)`, deletedLink);
        const deletedDetector = yield* makeExecutableReplacementDetector({
          selfExePath: deletedLink,
          executablePath: binaryPath,
        });
        expect(yield* deletedDetector).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
