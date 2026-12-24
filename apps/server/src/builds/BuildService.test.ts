import {
  BuildServiceWatchError,
  type BuildServiceLogReadError,
} from "@t3tools/build-service-client/client";
import type {
  BuildLogReadReply,
  BuildRecord,
  BuildServiceSnapshot,
} from "@t3tools/build-service-client/protocol";
import {
  BUILD_LOG_TAIL_BYTES,
  BuildsControlError,
  type BuildLogChunk,
  type BuildsPageEvent,
  type BuildsSummary,
} from "@t3tools/contracts/builds";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BuildService from "./BuildService.ts";

const makeRecord = (overrides: Partial<BuildRecord> & { readonly id: number }): BuildRecord => ({
  requester: "thread-1",
  tool: "cargo",
  cwd: "/repo/project",
  args: ["build"],
  command: "cargo build",
  state: "building",
  why: "",
  askedAt: 1000,
  startedAt: 1100,
  estimateBytes: 4 * 1024 * 1024 * 1024,
  currentMemoryBytes: 1024 * 1024 * 1024,
  peakMemoryBytes: 1024 * 1024 * 1024,
  logPath: `/tmp/${overrides.id}.log`,
  logBytes: 12,
  callerCount: 1,
  ...overrides,
});

const makeSnapshot = (overrides: Partial<BuildServiceSnapshot> = {}): BuildServiceSnapshot => ({
  version: 1,
  mode: "running",
  drainRemaining: 0,
  modeSaved: true,
  maxConcurrent: 2,
  totalMemoryBytes: 64 * 1024 * 1024 * 1024,
  availableMemoryBytes: 24 * 1024 * 1024 * 1024,
  keepFreeBytes: 4 * 1024 * 1024 * 1024,
  freeForBuildsBytes: 16 * 1024 * 1024 * 1024,
  builds: [],
  ...overrides,
});

describe("BuildService diffing", () => {
  it("returns null for identical snapshots and emits only changed fields, upserts, and removals", () => {
    const first = BuildService.snapshotToBuildsPage(
      makeSnapshot({
        builds: [
          makeRecord({ id: 1, state: "building", logBytes: 10 }),
          makeRecord({ id: 2, state: "waiting", why: "waiting for memory", logBytes: 0 }),
        ],
      }),
    );

    expect(BuildService.diffBuildsPage(first, first)).toBeNull();

    const second = BuildService.snapshotToBuildsPage(
      makeSnapshot({
        mode: "paused",
        reason: "releasing",
        builds: [
          makeRecord({ id: 1, state: "building", logBytes: 42 }),
          makeRecord({ id: 3, state: "waiting", why: "held", logBytes: 0 }),
        ],
      }),
    );

    const delta = BuildService.diffBuildsPage(first, second);
    expect(delta).not.toBeNull();
    expect(delta?.mode).toBe("paused");
    expect(delta?.reason).toBe("releasing");
    expect(delta?.state).toBeUndefined();
    expect(delta?.maxConcurrent).toBeUndefined();
    expect(delta?.upsertedBuilds?.map((b) => b.id)).toEqual([1, 3]);
    expect(delta?.removedBuildIds).toEqual([2]);
  });
});

describe("BuildService ref-counted watch connection and streaming", () => {
  it.effect(
    "connects only while subscribed, shares one watch stream, closes on last unsubscribe, and reconnects while subscribed",
    () =>
      Effect.gen(function* () {
        let presence: "not-installed" | "present" = "present";
        let activeWatches = 0;
        let totalWatches = 0;
        let currentWatchQueue: Queue.Queue<
          BuildServiceSnapshot,
          BuildServiceWatchError | Cause.Done
        > | null = null;
        let watchConnected = yield* Deferred.make<void>();
        let watchClosed = yield* Deferred.make<void>();

        const logs = new Map<number, { data: string; finished: boolean }>();

        const fakeClient = BuildService.BuildServiceClient.of({
          detectState: Effect.sync(() => presence),
          watchSnapshots: Stream.unwrap(
            Effect.acquireRelease(
              Effect.gen(function* () {
                const queue = yield* Queue.unbounded<
                  BuildServiceSnapshot,
                  BuildServiceWatchError | Cause.Done
                >();
                currentWatchQueue = queue;
                activeWatches += 1;
                totalWatches += 1;
                yield* Deferred.succeed(watchConnected, undefined);
                return queue;
              }),
              (queue) =>
                Effect.gen(function* () {
                  activeWatches -= 1;
                  if (currentWatchQueue === queue) {
                    currentWatchQueue = null;
                  }
                  yield* Queue.end(queue);
                  yield* Deferred.succeed(watchClosed, undefined);
                }),
            ).pipe(Effect.map(Stream.fromQueue)),
          ),
          readLog: (input) =>
            Effect.sync(() => {
              const entry = logs.get(input.buildId) ?? { data: "", finished: false };
              const buf = Buffer.from(entry.data, "utf8");
              const start = Math.min(input.offset, buf.length);
              const end = Math.min(buf.length, start + input.maxBytes);
              return {
                buildId: input.buildId,
                offset: start,
                nextOffset: end,
                totalBytes: buf.length,
                eof: entry.finished && end >= buf.length,
                dataBase64: buf.subarray(start, end).toString("base64"),
              } satisfies BuildLogReadReply;
            }) as Effect.Effect<BuildLogReadReply, BuildServiceLogReadError>,
          stopBuild: () => Effect.fail(new BuildsControlError({ reason: "not-running" })),
          setQueueMode: () => Effect.fail(new BuildsControlError({ reason: "not-running" })),
        });

        const service = yield* BuildService.make({
          reconnectInitialMs: 100,
          reconnectMaxMs: 400,
          notInstalledRetryMs: 500,
        }).pipe(Effect.provideService(BuildService.BuildServiceClient, fakeClient));

        // No subscribers -> no watch connection opened.
        expect(totalWatches).toBe(0);
        expect(activeWatches).toBe(0);

        const summaryEvents = yield* Queue.unbounded<BuildsSummary>();
        const pageEvents = yield* Queue.unbounded<BuildsPageEvent>();

        const summaryFiber = yield* service.subscribeSummary.pipe(
          Stream.runForEach((event) => Queue.offer(summaryEvents, event)),
          Effect.forkScoped,
        );
        const pageFiber = yield* service.subscribePage.pipe(
          Stream.runForEach((event) => Queue.offer(pageEvents, event)),
          Effect.forkScoped,
        );

        yield* Deferred.await(watchConnected);
        expect(totalWatches).toBe(1);
        expect(activeWatches).toBe(1);

        logs.set(1, { data: "first line\n", finished: false });
        yield* Queue.offer(
          currentWatchQueue!,
          makeSnapshot({
            builds: [makeRecord({ id: 1, state: "building", logBytes: "first line\n".length })],
          }),
        );

        const firstSummary = yield* Queue.take(summaryEvents);
        expect(firstSummary).toEqual({
          state: "ok",
          mode: "running",
          waitingCount: 0,
          runningCount: 1,
        });

        const firstPage = yield* Queue.take(pageEvents);
        expect(firstPage.type).toBe("snapshot");
        if (firstPage.type === "snapshot") {
          expect(firstPage.builds.map((b) => b.id)).toEqual([1]);
        }

        // Subscribe to build 1 log and verify incremental append driven by watch snapshot.
        const logEvents = yield* Queue.unbounded<BuildLogChunk>();
        const logFiber = yield* service.subscribeLog({ buildId: 1 }).pipe(
          Stream.runForEach((chunk) => Queue.offer(logEvents, chunk)),
          Effect.forkScoped,
        );

        const chunk1 = yield* Queue.take(logEvents);
        expect(chunk1.text).toBe("first line\n");
        expect(chunk1.eof).toBe(false);

        // Append more log output and finish the build; only a delta goes to page subscribers.
        logs.set(1, { data: "first line\nsecond line\n", finished: true });
        yield* Queue.offer(
          currentWatchQueue!,
          makeSnapshot({
            builds: [
              makeRecord({
                id: 1,
                state: "passed",
                endedAt: 2000,
                exitCode: 0,
                logBytes: "first line\nsecond line\n".length,
              }),
            ],
          }),
        );

        const chunk2 = yield* Queue.take(logEvents);
        expect(chunk2.text).toBe("second line\n");
        expect(chunk2.eof).toBe(true);
        yield* Fiber.await(logFiber);

        const pageDelta = yield* Queue.take(pageEvents);
        expect(pageDelta.type).toBe("delta");
        if (pageDelta.type === "delta") {
          expect(pageDelta.upsertedBuilds?.[0]?.state).toBe("passed");
        }

        const nextSummary = yield* Queue.take(summaryEvents);
        expect(nextSummary.runningCount).toBe(0);

        // Simulate service stopping: watch ends cleanly -> reports not-running, then reconnects on backoff.
        watchConnected = yield* Deferred.make<void>();
        yield* Queue.end(currentWatchQueue!);

        const downSummary = yield* Queue.take(summaryEvents);
        expect(downSummary.state).toBe("not-running");

        yield* TestClock.adjust(Duration.millis(100));
        yield* Deferred.await(watchConnected);
        expect(totalWatches).toBe(2);
        expect(activeWatches).toBe(1);

        // Disconnect all subscribers -> watch connection closes immediately.
        watchClosed = yield* Deferred.make<void>();
        yield* Fiber.interrupt(summaryFiber);
        yield* Fiber.interrupt(pageFiber);
        yield* Deferred.await(watchClosed);
        expect(activeWatches).toBe(0);

        // When state dir / socket are absent, reports not-installed as data.
        presence = "not-installed";
        const notInstalledSummary = yield* service.subscribeSummary.pipe(
          Stream.take(1),
          Stream.runCollect,
        );
        expect(Array.from(notInstalledSummary)[0]?.state).toBe("not-installed");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "defaults large logs to the last 2 MiB aligned to a newline or UTF-8 boundary while keeping explicit fromOffset",
    () =>
      Effect.gen(function* () {
        const prefix = "a".repeat(120) + "partial-before-cut\n";
        const firstWholeLine = "first-whole-line\n";
        // Cut lands 10 bytes before the end of prefix, inside "partial-before-cut\n".
        const filler = "x".repeat(BUILD_LOG_TAIL_BYTES - firstWholeLine.length - 10);
        const newlineLog = Buffer.from(prefix + firstWholeLine + filler, "utf8");

        // Build a > 2 MiB log with no newlines whose tail cut lands in the middle of a 4-byte emoji.
        const emoji = Buffer.from("🚀", "utf8"); // 4 bytes
        const headPad = Buffer.alloc(102, 0x61); // 'a'
        const tailBody = Buffer.alloc(BUILD_LOG_TAIL_BYTES - 2, 0x62); // 'b'
        // totalBytes = 102 + 4 + (2 MiB - 2) = 2 MiB + 104; tail start = 104, which is byte 2 of emoji!
        const utf8Log = Buffer.concat([headPad, emoji, tailBody]);

        const logBuffers = new Map<number, Buffer>([
          [10, newlineLog],
          [11, utf8Log],
        ]);
        const readOffsets: Array<{ readonly buildId: number; readonly offset: number }> = [];

        const fakeClient = BuildService.BuildServiceClient.of({
          detectState: Effect.succeed("present" as const),
          watchSnapshots: Stream.make(
            makeSnapshot({
              builds: [
                makeRecord({ id: 10, state: "passed", logBytes: newlineLog.length }),
                makeRecord({ id: 11, state: "passed", logBytes: utf8Log.length }),
              ],
            }),
          ).pipe(Stream.concat(Stream.never)),
          readLog: (input) =>
            Effect.sync(() => {
              readOffsets.push({ buildId: input.buildId, offset: input.offset });
              const buf = logBuffers.get(input.buildId) ?? Buffer.alloc(0);
              const start = Math.min(input.offset, buf.length);
              const end = Math.min(buf.length, start + input.maxBytes);
              return {
                buildId: input.buildId,
                offset: start,
                nextOffset: end,
                totalBytes: buf.length,
                eof: end >= buf.length,
                dataBase64: buf.subarray(start, end).toString("base64"),
              } satisfies BuildLogReadReply;
            }) as Effect.Effect<BuildLogReadReply, BuildServiceLogReadError>,
          stopBuild: () => Effect.fail(new BuildsControlError({ reason: "not-running" })),
          setQueueMode: () => Effect.fail(new BuildsControlError({ reason: "not-running" })),
        });

        const service = yield* BuildService.make().pipe(
          Effect.provideService(BuildService.BuildServiceClient, fakeClient),
        );

        // 1. Default tail start aligns forward past the partial line's newline and reports offset > 0.
        const newlineChunks = Array.from(
          yield* service.subscribeLog({ buildId: 10 }).pipe(Stream.runCollect),
        );
        expect(readOffsets[0]).toEqual({
          buildId: 10,
          offset: newlineLog.length - BUILD_LOG_TAIL_BYTES,
        });
        expect(newlineChunks[0]!.offset).toBeGreaterThan(0);
        expect(newlineChunks[0]!.text.startsWith(firstWholeLine)).toBe(true);
        expect(newlineChunks.at(-1)!.eof).toBe(true);

        // 2. Without newlines, tail start advances past UTF-8 continuation bytes (no U+FFFD).
        const utf8Chunks = Array.from(
          yield* service.subscribeLog({ buildId: 11 }).pipe(Stream.runCollect),
        );
        expect(utf8Chunks[0]!.offset).toBe(106);
        expect(utf8Chunks[0]!.text.includes("\uFFFD")).toBe(false);
        expect(utf8Chunks[0]!.text.startsWith("bbbb")).toBe(true);

        // 3. Explicit fromOffset: 0 still streams from byte 0.
        const explicitChunks = Array.from(
          yield* service
            .subscribeLog({ buildId: 10, fromOffset: 0 })
            .pipe(Stream.take(1), Stream.runCollect),
        );
        expect(explicitChunks[0]!.offset).toBe(0);
        expect(explicitChunks[0]!.text.startsWith("aaaa")).toBe(true);
      }).pipe(Effect.scoped),
  );
});
