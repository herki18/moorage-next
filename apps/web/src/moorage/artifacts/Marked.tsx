import { wordsPattern } from "@t3tools/shared/findText";
import type { MoorageArtifactFound } from "@t3tools/contracts/moorageArtifacts";

const MARK = "rounded-xs bg-warning/25 text-inherit";

/** A title with the words of the search marked: together, or else each of them. */
export function Marked({ text, words }: { readonly text: string; readonly words: string }) {
  if (words === "") return text;
  const [whole] = text.matchAll(wordsPattern(words));
  const places = whole
    ? [...text.matchAll(wordsPattern(words))]
    : words
        .split(/\s+/)
        .flatMap((word) => [...text.matchAll(wordsPattern(word))])
        .toSorted((a, b) => a.index - b.index);
  const parts: Array<React.ReactNode> = [];
  let at = 0;
  for (const { index, 0: match } of places) {
    if (index < at) continue;
    parts.push(
      text.slice(at, index),
      <mark key={index} className={MARK}>
        {match}
      </mark>,
    );
    at = index + match.length;
  }
  return [...parts, text.slice(at)];
}

/** The line around the first place of the words in what an artifact says. */
export function Snippet({ found }: { readonly found: MoorageArtifactFound }) {
  return (
    <>
      {found.before}
      <mark className={MARK}>{found.match}</mark>
      {found.after}
    </>
  );
}
