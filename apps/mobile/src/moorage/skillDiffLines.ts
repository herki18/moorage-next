import type { SkillFileDiff } from "@t3tools/client-runtime/moorage-skills";
import { structuredPatch } from "diff";

/** Two texts with little in common take long to compare; then all of both shows. */
const COMPARE_MS = 1_000;

export interface SkillDiffLine {
  readonly content: string;
  readonly change: "context" | "add" | "delete";
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  readonly hunk: number;
}

function wholeText(text: string, change: "add" | "delete"): ReadonlyArray<SkillDiffLine> {
  if (text === "") return [];
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((content, index) => ({
      content,
      change,
      oldLineNumber: change === "delete" ? index + 1 : null,
      newLineNumber: change === "add" ? index + 1 : null,
      hunk: 0,
    }));
}

const known = new WeakMap<SkillFileDiff, ReadonlyArray<SkillDiffLine>>();

/** The changed lines with some around them; all of a file that is new or gone. */
export function skillDiffLines(diff: SkillFileDiff): ReadonlyArray<SkillDiffLine> {
  const lines = known.get(diff) ?? compare(diff);
  known.set(diff, lines);
  return lines;
}

function compare({ path, before, after }: SkillFileDiff): ReadonlyArray<SkillDiffLine> {
  if (before === after) return [];
  const patch =
    before === null || after === null
      ? undefined
      : structuredPatch(path, path, before, after, undefined, undefined, {
          context: 3,
          timeout: COMPARE_MS,
        });
  if (patch === undefined)
    return [...wholeText(before ?? "", "delete"), ...wholeText(after ?? "", "add")];
  return patch.hunks.flatMap(({ oldStart, newStart, lines }, hunk) => {
    let oldLine = oldStart;
    let newLine = newStart;
    return lines.flatMap((line): ReadonlyArray<SkillDiffLine> => {
      const content = line.slice(1);
      if (line[0] === "+")
        return [{ content, change: "add", oldLineNumber: null, newLineNumber: newLine++, hunk }];
      if (line[0] === "-")
        return [{ content, change: "delete", oldLineNumber: oldLine++, newLineNumber: null, hunk }];
      // "\\ No newline at end of file"
      if (line[0] !== " ") return [];
      return [
        {
          content,
          change: "context",
          oldLineNumber: oldLine++,
          newLineNumber: newLine++,
          hunk,
        },
      ];
    });
  });
}
