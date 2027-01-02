import { diffArrays, diffWordsWithSpace } from "diff";

/** One passage of a text as its reader sees it: a paragraph, a heading, a line of a table. */
export interface Passage {
  readonly text: string;
  readonly isHeading?: true | undefined;
}

export interface TextPart {
  readonly text: string;
  /** Missing where both texts say the same. */
  readonly is?: "added" | "removed";
}

export interface TextChange {
  readonly is: "added" | "removed" | "changed";
  /** The heading it stands under, or null above the first one. */
  readonly under: string | null;
  /** It is that heading itself. */
  readonly isHeading?: true;
  readonly parts: ReadonlyArray<TextPart>;
}

/** Past this many passages added and removed, the texts are two different ones. */
const MAX_EDITS = 2_000;
/** The same inside one passage, which in some files is a very long line. */
const MAX_WORD_EDITS = 500;
/** How far ahead an old passage is looked for, as each try compares two passages word by word. */
const LOOK_AHEAD = 12;
/** How much of two passages has to be the same for one to be the other, written anew. */
const SAME_PASSAGE = 0.4;

/** Fewer words than this between two edits are shared by chance, and say nothing to a reader. */
const MIN_SHARED_WORDS = 3;

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Joins edits with next to nothing between them, so that each reads as one: the old, then the new. */
function joined(parts: ReadonlyArray<TextPart>): ReadonlyArray<TextPart> {
  const result: Array<TextPart> = [];
  let removed = "";
  let added = "";
  const end = () => {
    if (removed) result.push({ text: removed, is: "removed" });
    if (added) result.push({ text: added, is: "added" });
    removed = added = "";
  };
  for (const [position, part] of parts.entries()) {
    const isBetween = (removed || added) && position < parts.length - 1;
    if (part.is === undefined && !(isBetween && wordCount(part.text) < MIN_SHARED_WORDS)) {
      end();
      result.push(part);
      continue;
    }
    if (part.is !== "added") removed += part.text;
    if (part.is !== "removed") added += part.text;
  }
  end();
  return result;
}

const lengthOf = (parts: ReadonlyArray<TextPart>, is: TextPart["is"]) =>
  parts.reduce((total, part) => (part.is === is ? total + part.text.trim().length : total), 0);

/** One passage written anew, word by word; null when the two have too little in common. */
function rewritten(before: string, after: string): ReadonlyArray<TextPart> | null {
  const shorter = Math.min(before.length, after.length);
  if (shorter < SAME_PASSAGE * Math.max(before.length, after.length)) return null;
  const words = diffWordsWithSpace(before, after, { maxEditLength: MAX_WORD_EDITS });
  if (words === undefined) return null;
  const parts = joined(
    words.map(({ value, added, removed }): TextPart => ({
      text: value,
      ...(added ? { is: "added" } : removed ? { is: "removed" } : {}),
    })),
  );
  const same = lengthOf(parts, undefined);
  const longer = same + Math.max(lengthOf(parts, "added"), lengthOf(parts, "removed"));
  return same >= SAME_PASSAGE * longer ? parts : null;
}

/** What a reader of one text has to know about the next; null when too much is different. */
export function textChanges(
  before: ReadonlyArray<Passage>,
  after: ReadonlyArray<Passage>,
): ReadonlyArray<TextChange> | null {
  const runs = diffArrays([...before], [...after], {
    comparator: (left, right) => left.text === right.text,
    maxEditLength: MAX_EDITS,
  });
  if (runs === undefined) return null;
  const changes: Array<TextChange> = [];
  let under: string | null = null;
  const pass = ({ text, isHeading }: Passage) => {
    if (isHeading) under = text;
  };
  const put = ({ isHeading }: Pick<Passage, "isHeading">, change: TextChange) =>
    void changes.push(isHeading ? { ...change, isHeading } : change);
  const takeOut = (passages: ReadonlyArray<Passage>) => {
    let heading = under;
    for (const { text, isHeading } of passages) {
      if (isHeading) heading = text;
      put({ isHeading }, { is: "removed", under: heading, parts: [{ text, is: "removed" }] });
    }
  };
  const putIn = (passages: ReadonlyArray<Passage>) => {
    for (const passage of passages) {
      pass(passage);
      put(passage, { is: "added", under, parts: [{ text: passage.text, is: "added" }] });
    }
  };
  let gone: Array<Passage> = [];
  for (const { value, added, removed } of runs) {
    if (removed) {
      gone = value;
      continue;
    }
    let fresh: Array<Passage> = [];
    for (const passage of added ? value : []) {
      let parts: ReadonlyArray<TextPart> | null = null;
      const at = gone
        .slice(0, LOOK_AHEAD)
        .findIndex(({ text }) => (parts = rewritten(text, passage.text)) !== null);
      if (parts === null) {
        fresh.push(passage);
        continue;
      }
      // The order is kept, so what was passed over on the way to its match was taken out.
      takeOut(gone.slice(0, at));
      putIn(fresh);
      pass(passage);
      put(passage, { is: "changed", under, parts });
      gone = gone.slice(at + 1);
      fresh = [];
    }
    takeOut(gone);
    putIn(fresh);
    gone = [];
    if (!added) value.forEach(pass);
  }
  takeOut(gone);
  return changes;
}
