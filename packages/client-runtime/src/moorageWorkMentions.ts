export type WorkMentionKind = "bug" | "story" | "feature" | "epic" | "task";

/** A Work Item as a message names it. A kind's word only names an item of that kind. */
export interface WorkMention {
  readonly kind: WorkMentionKind | null;
  readonly number: number;
}

// "Bug 233", "Story #12", "Task#7", "Work Item 7". A bare `#233` is left alone: it means a pull
// request too. "Task 1.2" and "Bug 233.ts" name no item.
export const WORK_MENTION_WORDS = String.raw`(Bug|Story|Feature|Epic|Task|Work Item)(?:[  ]#?|#)(\d{1,9})(?![\p{L}\p{N}_]|\.[\p{L}\p{N}])`;
export const WORK_MENTION_BEFORE = String.raw`(?<![\p{L}\p{N}_#/.-])`;

export const workMentionOf = (word: string, number: string): WorkMention => {
  const kind = word.toLowerCase();
  return { kind: kind === "work item" ? null : (kind as WorkMentionKind), number: Number(number) };
};

/** Each distinct way a text names an item, as written. */
export function workMentionsIn(
  text: string,
): ReadonlyArray<WorkMention & { readonly written: string }> {
  const found = new Map<string, WorkMention & { readonly written: string }>();
  const pattern = new RegExp(WORK_MENTION_BEFORE + WORK_MENTION_WORDS, "gu");
  for (const [written, word, number] of text.matchAll(pattern))
    if (word !== undefined && number !== undefined && !found.has(written))
      found.set(written, { ...workMentionOf(word, number), written });
  return [...found.values()];
}

const WITH_TITLE = new RegExp(String.raw`^\s*${WORK_MENTION_WORDS}(.+)$`, "su");

const bare = (text: string) =>
  text.replace(/\s+/g, " ").replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, "");

/** A link's text that names an item and goes on, as `Bug 233, "Its title"`. */
export function workMentionWithTitle(
  label: string,
): (WorkMention & { readonly written: string; readonly title: string }) | null {
  const [, word, number, rest] = WITH_TITLE.exec(label) ?? [];
  if (word === undefined || number === undefined || rest === undefined) return null;
  return {
    ...workMentionOf(word, number),
    written: label.trimStart().slice(0, label.trimStart().length - rest.length),
    title: bare(rest),
  };
}

/** Whether the words after an item's name are its own title, so the link names only it. */
export const isTitleOf = (written: string, title: string) =>
  written !== "" && written === bare(title);
