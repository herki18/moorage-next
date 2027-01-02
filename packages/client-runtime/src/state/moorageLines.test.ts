import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EndedTurn, TurnCommand, TurnsPage } from "@t3tools/contracts/moorageTurns";
import { mSource } from "gt-i18n";

import { withTurnsUpdate } from "./moorageTurns.ts";
import { endedLines, isFailedLine, pressTwice, runningLines, searchLines } from "./moorageLines.ts";

const thread = ThreadId.make("thread-1");
const ran = (id: string, ended: number, change: Partial<EndedTurn> = {}): EndedTurn => ({
  id,
  thread,
  projectId: null,
  project: "harbour",
  program: "cargo",
  kind: "rust",
  ended,
  waited: 0,
  took: 5,
  asks: null,
  peak: null,
  processor: null,
  outOfMemory: false,
  code: 0,
  how: "ok",
  ...change,
});
const pageWith = (change: Partial<TurnsPage>): TurnsPage => ({
  status: "ok",
  off: false,
  total: 4,
  isTotalAutomatic: true,
  kinds: {},
  projects: [],
  limitsKeptBy: null,
  memory: { total: 8e9, available: 8e9 },
  commands: [],
  loose: [],
  ended: [],
  memoryEnds: [],
  agents: { automaticWorkers: 2, memory: null },
  ...change,
});
const ended = (change: Partial<TurnsPage>) =>
  endedLines(pageWith(change), 1_000, mSource, "linux").map((line) => ({
    ids: line.ids,
    isFailed: isFailedLine(line),
  }));
const fold = (...ids: ReadonlyArray<string>) => ({ ids, isFailed: false });

it("folds runs that worked, but never across a failure of the same command", () => {
  const failed = { how: "failed", code: 1 };
  expect(
    ended({
      ended: [
        ran("6", 60),
        ran("5", 50, failed),
        ran("4", 40),
        ran("other", 35, { ...failed, program: "tsc" }),
        ran("3", 30),
        ran("stopped", 25, { how: "stopped" }),
        ran("2", 20),
        ran("1", 10, { thread: ThreadId.make("thread-2") }),
      ],
    }),
  ).toEqual([
    fold("6"),
    { ids: ["5"], isFailed: true },
    fold("4", "3", "2"),
    { ids: ["other"], isFailed: true },
    fold("stopped"),
    fold("1"),
  ]);
});

it("does not fold across memory running out in the thread, nor runs of threads it can't tell", () => {
  const memoryEnds = [
    { ended: 15, agent: "Codex", thread, count: 1, reached: "agent", limit: 6e9 } as const,
  ];
  expect(ended({ ended: [ran("2", 20), ran("1", 10)], memoryEnds }).map(({ ids }) => ids)).toEqual([
    ["2"],
    ["15 Codex thread-1 "],
    ["1"],
  ]);
  const seen = [ran("2", 20), ran("1", 10)].map(({ thread: _, ...rest }) => rest);
  expect(ended({ ended: seen })).toEqual([fold("2"), fold("1")]);
});

it("puts the changes of a page into its lists", () => {
  const page = pageWith({ ended: [ran("2", 20), ran("1", 10)], total: 4 });
  const added = [ran("3", 30)];
  const next = withTurnsUpdate(page, { total: 5, endedChanges: { added, gone: ["1"] } });
  expect(next.ended.map(({ id }) => id)).toEqual(["3", "2"]);
  expect(next.total).toBe(5);
  // An older server sends the whole list.
  expect(withTurnsUpdate(next, { ended: added }).ended).toEqual(added);
});

it("puts what is stuck first, and finds a line by the title of its thread", () => {
  const command = (id: string, idle: number | null): TurnCommand => ({
    id,
    thread,
    projectId: null,
    project: "harbour",
    program: "cargo",
    kind: "rust",
    asked: 10,
    started: 20,
    idle,
    paused: false,
    inside: false,
    asks: null,
    needs: null,
    isSmall: false,
    used: null,
    why: null,
  });
  const lines = runningLines(
    pageWith({ commands: [command("1", null), command("2", 500)] }),
    1_000,
    mSource,
  );
  expect(lines.map(({ key }) => key)).toEqual(["2", "1"]);
  const titles = new Map([[thread, "Fix the mobile drawer"]]);
  expect(searchLines(lines, "drawer CARGO", titles)).toHaveLength(2);
  expect(searchLines(lines, "drawer tsc", titles)).toHaveLength(0);
});

it("does something only when the same line is pressed again, and not by a double click", () => {
  const asked = { key: "stop 1", at: 1_000 };
  expect(pressTwice(null, "stop 1", 1_000)).toBe("ask");
  expect(pressTwice(asked, "stop 1", 1_450)).toBe("wait");
  expect(pressTwice(asked, "stop 1", 2_000)).toBe("do");
  expect(pressTwice(asked, "stop 2", 2_000)).toBe("ask");
  expect(pressTwice(asked, "stop 1", 9_000)).toBe("ask");
});
