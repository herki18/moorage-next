/** What each page put into a draft last, so pressing its button again changes it in place. */
const given = new Map<string, string>();

/** Where a page's answers go in a draft: over the ones it gave before, else at the end. */
export function placePageAnswers({
  draftKey,
  draft,
  title,
  text,
}: {
  readonly draftKey: string;
  readonly draft: string;
  readonly title: string;
  readonly text: string;
}): {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly next: string;
} {
  const key = `${draftKey}\n${title}`;
  const words = `My answers in “${title}”:\n${text}`;
  const before = given.get(key);
  const at = before === undefined ? -1 : draft.lastIndexOf(before);
  given.set(key, words);
  const start = at < 0 ? draft.length : at;
  const end = at < 0 ? draft.length : at + before!.length;
  const value = at < 0 && draft.trim() !== "" ? `\n\n${words}` : words;
  return { start, end, value, next: draft.slice(0, start) + value + draft.slice(end) };
}
