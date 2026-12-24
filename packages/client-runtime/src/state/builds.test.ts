import {
  BUILD_LOG_TAIL_BYTES,
  type BuildItem,
  type BuildsPageSnapshot,
} from "@t3tools/contracts/builds";
import { describe, expect, it } from "vite-plus/test";

import { applyBuildLogChunk, applyBuildsPageEvent, splitBuildLogBlocks } from "./builds.ts";

const makeBuild = (overrides: Partial<BuildItem> & { readonly id: number }): BuildItem => ({
  requester: "thread-1",
  tool: "cargo",
  cwd: "/repo/app",
  command: "cargo test",
  state: "building",
  why: "",
  askedAt: 1_000,
  startedAt: 1_200,
  logBytes: 0,
  ...overrides,
});

const makeSnapshot = (overrides: Partial<BuildsPageSnapshot> = {}): BuildsPageSnapshot => ({
  type: "snapshot",
  state: "ok",
  mode: "running",
  reason: null,
  changedAt: null,
  drainRemaining: 0,
  modeSaved: true,
  maxConcurrent: 2,
  memory: {
    totalBytes: 64 * 1024 * 1024 * 1024,
    availableBytes: 32 * 1024 * 1024 * 1024,
    freeForBuildsBytes: 24 * 1024 * 1024 * 1024,
    keepFreeBytes: 4 * 1024 * 1024 * 1024,
    buildsBytes: 2 * 1024 * 1024 * 1024,
  },
  builds: [],
  ...overrides,
});

describe("applyBuildsPageEvent", () => {
  it("applies a snapshot then incremental field updates, upserts, and removals", () => {
    const initial = applyBuildsPageEvent(
      null,
      makeSnapshot({
        builds: [
          makeBuild({ id: 2, state: "waiting", why: "memory" }),
          makeBuild({ id: 1, state: "building", logBytes: 10 }),
        ],
      }),
    );
    expect(initial.builds.map((item) => item.id)).toEqual([2, 1]);

    const afterUpdate = applyBuildsPageEvent(initial, {
      type: "delta",
      mode: "paused",
      reason: "Releasing",
      upsertedBuilds: [
        makeBuild({ id: 1, state: "passed", endedAt: 2_000, exitCode: 0, logBytes: 120 }),
        makeBuild({ id: 3, state: "waiting", why: "held" }),
      ],
    });
    expect(afterUpdate.mode).toBe("paused");
    expect(afterUpdate.reason).toBe("Releasing");
    expect(afterUpdate.maxConcurrent).toBe(2);
    expect(afterUpdate.builds.map((item) => [item.id, item.state])).toEqual([
      [1, "passed"],
      [2, "waiting"],
      [3, "waiting"],
    ]);

    const afterRemoval = applyBuildsPageEvent(afterUpdate, {
      type: "delta",
      reason: null,
      removedBuildIds: [2],
    });
    expect(afterRemoval.reason).toBeNull();
    expect(afterRemoval.builds.map((item) => item.id)).toEqual([1, 3]);
  });
});

describe("applyBuildLogChunk", () => {
  it("marks a log that starts mid-file as truncated and preserves that flag across appends", () => {
    const first = applyBuildLogChunk(null, {
      buildId: 42,
      offset: 1024,
      nextOffset: 1036,
      totalBytes: 1036,
      text: "tail line 1\n",
      eof: false,
    });
    expect(first.truncated).toBe(true);
    expect(first.chunks.map((c) => c.text)).toEqual(["tail line 1\n"]);
    expect(first.nextOffset).toBe(1036);

    const second = applyBuildLogChunk(first, {
      buildId: 42,
      offset: 1036,
      nextOffset: 1048,
      totalBytes: 1048,
      text: "tail line 2\n",
      eof: true,
    });
    expect(second.truncated).toBe(true);
    expect(second.eof).toBe(true);
    expect(second.chunks.map((c) => c.text)).toEqual(["tail line 1\n", "tail line 2\n"]);
  });

  it("drops oldest chunks and marks truncated when incoming chunks cross the 2 MiB cap", () => {
    const halfCap = BUILD_LOG_TAIL_BYTES / 2;
    const chunkA = "a".repeat(halfCap);
    const chunkB = "b".repeat(halfCap);
    const chunkC = "c".repeat(1024);

    let view = applyBuildLogChunk(null, {
      buildId: 7,
      offset: 0,
      nextOffset: halfCap,
      totalBytes: halfCap,
      text: chunkA,
      eof: false,
    });
    expect(view.truncated).toBe(false);

    view = applyBuildLogChunk(view, {
      buildId: 7,
      offset: halfCap,
      nextOffset: BUILD_LOG_TAIL_BYTES,
      totalBytes: BUILD_LOG_TAIL_BYTES,
      text: chunkB,
      eof: false,
    });
    expect(view.truncated).toBe(false);
    expect(view.totalVisibleBytes).toBe(BUILD_LOG_TAIL_BYTES);
    expect(view.chunks).toHaveLength(2);

    view = applyBuildLogChunk(view, {
      buildId: 7,
      offset: BUILD_LOG_TAIL_BYTES,
      nextOffset: BUILD_LOG_TAIL_BYTES + 1024,
      totalBytes: BUILD_LOG_TAIL_BYTES + 1024,
      text: chunkC,
      eof: true,
    });
    expect(view.truncated).toBe(true);
    expect(view.totalVisibleBytes).toBe(halfCap + 1024);
    expect(view.chunks.map((c) => c.offset)).toEqual([halfCap, BUILD_LOG_TAIL_BYTES]);
    expect(view.eof).toBe(true);
  });

  it("ignores stale chunks and resets state when buildId changes", () => {
    const first = applyBuildLogChunk(null, {
      buildId: 1,
      offset: 0,
      nextOffset: 10,
      totalBytes: 10,
      text: "0123456789",
      eof: false,
    });
    const stale = applyBuildLogChunk(first, {
      buildId: 1,
      offset: 0,
      nextOffset: 5,
      totalBytes: 10,
      text: "01234",
      eof: false,
    });
    expect(stale).toBe(first);

    const switched = applyBuildLogChunk(first, {
      buildId: 2,
      offset: 0,
      nextOffset: 4,
      totalBytes: 4,
      text: "next",
      eof: true,
    });
    expect(switched.buildId).toBe(2);
    expect(switched.truncated).toBe(false);
    expect(switched.chunks.map((c) => c.text)).toEqual(["next"]);
  });
});

describe("splitBuildLogBlocks", () => {
  it("splits long chunks into bounded blocks and joins mid-line chunk boundaries", () => {
    const view = applyBuildLogChunk(
      applyBuildLogChunk(null, {
        buildId: 9,
        offset: 0,
        nextOffset: 10,
        totalBytes: 10,
        text: "line 1\npar",
        eof: false,
      }),
      {
        buildId: 9,
        offset: 10,
        nextOffset: 24,
        totalBytes: 24,
        text: "tial\n" + "x".repeat(5000),
        eof: true,
      },
    );

    const blocks = splitBuildLogBlocks(view.chunks);
    expect(blocks[0]!.text).toBe("line 1\npartial");
    expect(blocks.every((block) => block.text.length <= 4096)).toBe(true);
    expect(
      blocks
        .slice(1)
        .map((block) => block.text)
        .join(""),
    ).toBe("x".repeat(5000));
  });
});
