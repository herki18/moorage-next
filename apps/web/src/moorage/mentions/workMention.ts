import type { Element, ElementContent, Root } from "hast";
import {
  WORK_MENTION_BEFORE,
  WORK_MENTION_WORDS as WORDS,
  workMentionOf as mentionOf,
  type WorkMention,
} from "@t3tools/client-runtime/moorage-work-mentions";

export type { WorkMention };
export { isTitleOf, workMentionWithTitle } from "@t3tools/client-runtime/moorage-work-mentions";

const IN_TEXT = new RegExp(WORK_MENTION_BEFORE + WORDS, "gu");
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
  for (const found of value.matchAll(IN_TEXT)) {
    const [text] = found;
    if (found.index > start) parts.push({ type: "text", value: value.slice(start, found.index) });
    parts.push({
      type: "element",
      tagName: "a",
      // Where no chip may show, the link renderer shows an anchor so marked as its text.
      properties: { dataMoorageWork: "" },
      children: [{ type: "text", value: text }],
    });
    start = found.index + text.length;
  }
  if (start === 0) return null;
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
