/** What each page put into a draft last, so pressing its button again changes it in place. */
const given = new Map<string, string>();

/** Where a page's answers go in a draft: over the ones it gave before, else at the end. */
export function placePageAnswers({
  draftKey,
  draft,
  pageId,
  title,
  text,
  fits = () => true,
}: {
  readonly draftKey: string;
  readonly draft: string;
  /** The page itself, as two pages can have the same title. */
  readonly pageId: string;
  readonly title: string;
  readonly text: string;
  /** Whether the draft may get this long; the answers stay out of one that may not. */
  readonly fits?: (draft: string) => boolean;
}): {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly next: string;
} | null {
  const key = `${draftKey}\n${pageId}`;
  const words = `My answers in “${title}”:\n${text}`;
  const before = given.get(key);
  const at = before === undefined ? -1 : draft.lastIndexOf(before);
  const start = at < 0 ? draft.length : at;
  const end = at < 0 ? draft.length : at + before!.length;
  const value = at < 0 && draft.trim() !== "" ? `\n\n${words}` : words;
  const next = draft.slice(0, start) + value + draft.slice(end);
  if (!fits(next)) return null;
  given.set(key, words);
  return { start, end, value, next };
}
