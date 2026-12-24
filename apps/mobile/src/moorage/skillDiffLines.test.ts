import { describe, expect, it } from "vite-plus/test";

import { skillDiffLines } from "./skillDiffLines";

const shown = (before: string | null, after: string | null) =>
  skillDiffLines({ path: "scripts/run.sh", kind: "changed", before, after, executable: null }).map(
    ({ change, content, oldLineNumber, newLineNumber }) => [
      change,
      content,
      oldLineNumber,
      newLineNumber,
    ],
  );

// A person approves what these lines show, so nothing may be missing.
describe("skillDiffLines", () => {
  it("shows changed lines at their numbers, whatever they hold", () => {
    expect(shown("one\ntwo\n", "one\ndiff --git a b\u2028diff --git a b\n")).toEqual([
      ["context", "one", 1, 1],
      ["delete", "two", 2, null],
      ["add", "diff --git a b\u2028diff --git a b", null, 2],
    ]);
  });

  it("shows all of a new and of a removed file", () => {
    expect(shown(null, "a\n\nb")).toEqual([
      ["add", "a", null, 1],
      ["add", "", null, 2],
      ["add", "b", null, 3],
    ]);
    expect(shown("a\n", null)).toEqual([["delete", "a", 1, null]]);
  });

  it("shows a change of line endings only", () => {
    expect(shown("a\r\n", "a\n").map(([change]) => change)).toEqual(["delete", "add"]);
  });

  it("shows both texts whole when comparing them takes too long", () => {
    const text = (word: string) =>
      Array.from({ length: 20_000 }, (_, index) => `${word}${index}`).join("\n");
    const lines = shown(text("a"), text("b"));
    expect(lines.filter(([change]) => change === "delete")).toHaveLength(20_000);
    expect(lines.filter(([change]) => change === "add")).toHaveLength(20_000);
  });
});
