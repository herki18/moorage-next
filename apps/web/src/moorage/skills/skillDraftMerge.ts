import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { sortSkillFiles } from "@t3tools/shared/moorageSkillBundle";
import { diffArrays } from "diff";

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly lines: ReadonlyArray<string>;
}

const linesOf = (text: string) => text.split(/(?<=\n)/).filter((line) => line !== "");

/** What replaces lines `start` to `end` of `base`, in order. */
function editsOf(base: Array<string>, next: Array<string>): Array<Edit> {
  const edits: Array<Edit> = [];
  let at = 0;
  let open: { start: number; end: number; lines: Array<string> } | null = null;
  for (const part of diffArrays(base, next)) {
    if (!part.added && !part.removed) {
      at += part.value.length;
      open = null;
      continue;
    }
    if (open === null) {
      open = { start: at, end: at, lines: [] };
      edits.push(open);
    }
    if (part.added) open.lines.push(...part.value);
    else {
      at += part.value.length;
      open.end = at;
    }
  }
  return edits;
}

function applyEdits(
  base: ReadonlyArray<string>,
  edits: ReadonlyArray<Edit>,
  start: number,
  end: number,
): string {
  const out: Array<string> = [];
  let at = start;
  for (const edit of edits) {
    out.push(...base.slice(at, edit.start), ...edit.lines);
    at = edit.end;
  }
  return [...out, ...base.slice(at, end)].join("");
}

/**
 * Both sides' changes to one text. Changes to the same or neighbouring lines clash, and then mine
 * stand in the result until a person has chosen.
 */
export function mergeText(
  baseText: string,
  mineText: string,
  theirsText: string,
): { readonly text: string; readonly clashes: boolean } {
  const base = linesOf(baseText);
  const mine = editsOf(base, linesOf(mineText));
  const theirs = editsOf(base, linesOf(theirsText));
  const out: Array<string> = [];
  let clashes = false;
  let at = 0;
  while (mine.length > 0 || theirs.length > 0) {
    const start = Math.min(mine[0]?.start ?? Infinity, theirs[0]?.start ?? Infinity);
    let end = start;
    const mineHere: Array<Edit> = [];
    const theirsHere: Array<Edit> = [];
    for (;;) {
      const [from, to] =
        mine[0] !== undefined && mine[0].start <= end
          ? [mine, mineHere]
          : theirs[0] !== undefined && theirs[0].start <= end
            ? [theirs, theirsHere]
            : [null, null];
      if (from === null) break;
      const edit = from.shift()!;
      to.push(edit);
      end = Math.max(end, edit.end);
    }
    const mineLines = applyEdits(base, mineHere, start, end);
    const theirLines = applyEdits(base, theirsHere, start, end);
    out.push(base.slice(at, start).join(""));
    if (mineHere.length === 0) out.push(theirLines);
    else {
      out.push(mineLines);
      if (theirsHere.length > 0 && mineLines !== theirLines) clashes = true;
    }
    at = end;
  }
  out.push(base.slice(at).join(""));
  return { text: out.join(""), clashes };
}

export const sameSkillFile = (
  left: MoorageSkillFile | undefined,
  right: MoorageSkillFile | undefined,
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.text === right.text &&
    left.executable === right.executable);

const byPath = (files: ReadonlyArray<MoorageSkillFile>) =>
  new Map(files.map((file) => [file.path, file]));

/** Both sides' changes to a skill. In `clashes` mine stands, as it is or removed. */
export function mergeSkillFiles(
  base: ReadonlyArray<MoorageSkillFile>,
  mine: ReadonlyArray<MoorageSkillFile>,
  theirs: ReadonlyArray<MoorageSkillFile>,
): {
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly clashes: ReadonlyArray<string>;
} {
  const baseFiles = byPath(base);
  const myFiles = byPath(mine);
  const theirFiles = byPath(theirs);
  const files: Array<MoorageSkillFile> = [];
  const clashes: Array<string> = [];
  for (const path of new Set([...baseFiles.keys(), ...myFiles.keys(), ...theirFiles.keys()])) {
    const was = baseFiles.get(path);
    const my = myFiles.get(path);
    const their = theirFiles.get(path);
    if (sameSkillFile(my, their) || sameSkillFile(their, was)) {
      if (my !== undefined) files.push(my);
    } else if (sameSkillFile(my, was)) {
      if (their !== undefined) files.push(their);
    } else if (my === undefined || their === undefined) {
      if (my !== undefined) files.push(my);
      clashes.push(path);
    } else {
      const merged = mergeText(was?.text ?? "", my.text, their.text);
      if (merged.clashes) clashes.push(path);
      const executable = my.executable === was?.executable ? their.executable : my.executable;
      files.push({ path, text: merged.text, executable });
    }
  }
  return { files: sortSkillFiles(files), clashes: clashes.toSorted() };
}

/** New names both sides gave to the same file: a merge keeps both, so the text is there twice. */
export function renamedTwice(
  base: ReadonlyArray<MoorageSkillFile>,
  mine: ReadonlyArray<MoorageSkillFile>,
  theirs: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<string> {
  const known = byPath(base);
  const renamed = (files: ReadonlyArray<MoorageSkillFile>, text: string) =>
    files.filter((file) => !known.has(file.path) && file.text === text).map(({ path }) => path);
  const gone = base.filter(({ path }) => !byPath(mine).has(path) && !byPath(theirs).has(path));
  return gone.flatMap(({ text }) => {
    const [here] = renamed(mine, text);
    const [there] = renamed(theirs, text);
    return here === undefined || there === undefined || here === there ? [] : [here, there];
  });
}
