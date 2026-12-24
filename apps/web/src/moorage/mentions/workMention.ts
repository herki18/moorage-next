import type { Element, ElementContent, Root } from "hast";
import {
  findWorkMentions,
  WORK_MENTION_WORDS as WORDS,
  workMentionOf as mentionOf,
  type WorkMention,
} from "@t3tools/client-runtime/moorage-work-mentions";

export type { WorkMention };
export { isTitleOf, workMentionWithTitle } from "@t3tools/client-runtime/moorage-work-mentions";

const KIND_WORD = {
  bug: "Bug",
  story: "Story",
  feature: "Feature",
  epic: "Epic",
  task: "Task",
} as const satisfies Record<NonNullable<WorkMention["kind"]>, string>;

const AS_LABEL = new RegExp(String.raw`^\s*${WORDS}[\s\p{P}]*$`, "u");

/** A link's whole text, when it names an item. */
export function workMentionInLabel(label: string): WorkMention | null {
  const [, word, number] = AS_LABEL.exec(label) ?? [];
  return word === undefined || number === undefined ? null : mentionOf(word, number);
}

const SKIPPED = new Set(["a", "code", "pre", "kbd", "svg", "math", "script", "style"]);

function mentionParts(value: string): ElementContent[] | null {
  const parts: ElementContent[] = [];
  let start = 0;
  for (const { index, written: text, kind, number } of findWorkMentions(value)) {
    if (index > start) parts.push({ type: "text", value: value.slice(start, index) });
    parts.push({
      type: "element",
      tagName: "a",
      // Where no chip may show, the link renderer shows an anchor so marked as its text. One of a
      // group ("Bugs 1", "2") does not name its item by itself, so the mark does.
      properties: {
        dataMoorageWork: workMentionInLabel(text)
          ? ""
          : `${kind === null ? "Work Item" : KIND_WORD[kind]} ${number}`,
      },
      children: [{ type: "text", value: text }],
    });
    start = index + text.length;
  }
  if (parts.length === 0) return null;
  if (start < value.length) parts.push({ type: "text", value: value.slice(start) });
  return parts;
}

/**
 * Splits sanitized prose around the items it names, each as an anchor without an address that the
 * chat's link renderer draws as the item's chip, or as its text where there is no such item.
 */
export function addWorkMentions(node: Root | Element): void {
  const children: ElementContent[] = [];
  let changed = false;
  for (const child of node.children as ElementContent[]) {
    if (child.type === "element" && !SKIPPED.has(child.tagName)) addWorkMentions(child);
    const parts = child.type === "text" ? mentionParts(child.value) : null;
    if (parts) changed = true;
    children.push(...(parts ?? [child]));
  }
  if (changed) node.children = children;
}
