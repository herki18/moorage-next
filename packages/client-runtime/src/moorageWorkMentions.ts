export type WorkMentionKind = "bug" | "story" | "feature" | "epic" | "task";

/** A Work Item as a message names it. A kind's word only names an item of that kind. */
export interface WorkMention {
  readonly kind: WorkMentionKind | null;
  readonly number: number;
}

/** A name where a text has it. */
export interface WrittenWorkMention extends WorkMention {
  readonly written: string;
  /** For a later number of a group ("10198" in "Bugs 10197, 10198"), the group's text before it. */
  readonly before: string;
}

// Written out, so that the phone's own pattern engines read them as JavaScript does.
const UNSPACED = "\u3005-\u3007\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF";
/** What may stand before a name: Japanese, Chinese and Korean put no space around it. */
export const WORK_MENTION_BEFORE = String.raw`(?:(?<=[${UNSPACED}])|(?<![\p{L}\p{N}_#/.-]))`;
export const WORK_MENTION_AFTER = String.raw`(?:(?=[${UNSPACED}])|(?![\p{L}\p{N}_]|\.[\p{L}\p{N}]))`;

const SPACE = "[ \u00A0]";
// In lower case only a longer number counts: agents write "task 2" of their own steps.
const words = (names: string) =>
  `${names}|(?:${names.toLowerCase()})(?=${SPACE}?#?${String.raw`\d{3}`})`;
const ONE = words("Bug|Story|Feature|Epic|Task|Work Item");
const SEVERAL = words("Bugs|Stories|Features|Epics|Tasks|Work Items");
const NUMBER = String.raw`(?:${SPACE}#?|#)(\d{1,9})${WORK_MENTION_AFTER}`;

// "Bug 233", "Story #12", "Task#7", "Work Item 7". A bare `#233` is left alone: it means a pull
// request too. "Task 1.2" and "Bug 233.ts" name no item.
export const WORK_MENTION_WORDS = `(${ONE})${NUMBER}`;
const FIRST = new RegExp(`${WORK_MENTION_BEFORE}(${ONE}|${SEVERAL})${NUMBER}`, "gu");
const NEXT = new RegExp(
  String.raw`(,${SPACE}(?:(?:and|or|&)${SPACE})?|${SPACE}(?:and|or|&)${SPACE})(#?(\d{1,9}))${WORK_MENTION_AFTER}`,
  "uy",
);

export const workMentionOf = (word: string, number: string): WorkMention => {
  const kind = word.toLowerCase().replace(/ies$/, "y").replace(/s$/, "");
  return { kind: kind === "work item" ? null : (kind as WorkMentionKind), number: Number(number) };
};

/** Every name in a text, in order, with the numbers of a group ("Bugs 1, 2 and 3") each its own. */
export function findWorkMentions(
  text: string,
): ReadonlyArray<WrittenWorkMention & { readonly index: number }> {
  const found: Array<WrittenWorkMention & { readonly index: number }> = [];
  for (const { 0: written, 1: word = "", 2: first = "", index } of text.matchAll(FIRST)) {
    const { kind } = workMentionOf(word, first);
    found.push({ kind, number: Number(first), written, before: "", index });
    const several = word.toLowerCase().endsWith("s");
    NEXT.lastIndex = index + written.length;
    for (let next = NEXT.exec(text); next !== null; next = NEXT.exec(text)) {
      const [, joiner = "", member = "", number = ""] = next;
      // "Bug 10006, 3 tests": after one item's word, only a number like its own is another item.
      if (!several && number.length !== first.length) break;
      const at = next.index + joiner.length;
      const before = text.slice(index, at);
      found.push({ kind, number: Number(number), written: member, before, index: at });
      if (/and|or|&/.test(joiner)) break;
    }
  }
  return found;
}

/** Each distinct way a text names an item, as written. */
export function workMentionsIn(text: string): ReadonlyArray<WrittenWorkMention> {
  const distinct = new Map<string, WrittenWorkMention>();
  for (const { index: _, ...mention } of findWorkMentions(text))
    distinct.set(`${mention.before}\n${mention.written}`, mention);
  return [...distinct.values()];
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
