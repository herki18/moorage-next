import type { MoorageArtifactFound, MoorageNoteNode } from "@t3tools/contracts/moorageArtifacts";
import { wordsPattern } from "@t3tools/shared/findText";

import { decodeHtmlAttribute } from "../../project/ProjectFaviconResolver.ts";

/** Much longer than any page; a file of data can be far bigger than what anyone searches for. */
const MAX_TEXT = 1_000_000;

// SQLite lower-cases ASCII only, so text is folded here and searched as it is stored.
export const folded = (text: string) => text.normalize("NFC").toLowerCase();

/** One line for each that says something, without the space a reader does not see. */
export const tidyText = (text: string) =>
  text
    .slice(0, MAX_TEXT)
    .normalize("NFC")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");

/** These stand inside a line; every other element starts a line of its own. */
const IN_LINE = new Set(
  "a abbr b bdi bdo cite code data del dfn em font i ins kbd label mark q s samp small span strong sub sup time tspan u var wbr".split(
    " ",
  ),
);
/** What is between their tags is not read by anyone. */
const UNREAD = new Set(["script", "style", "template", "noscript", "title"]);

/** Where the tag that starts at `from` ends. A picture inside it can be many megabytes of text. */
function tagEnd(html: string, from: number) {
  for (let at = from; at < html.length; at += 1) {
    const char = html[at];
    if (char === ">") return at;
    if (char !== '"' && char !== "'") continue;
    const close = html.indexOf(char, at + 1);
    if (close < 0) return html.length;
    at = close;
  }
  return html.length;
}

/** The words of a page as its file has them. Nothing in it runs. */
export function textOfPage(html: string): string {
  let text = "";
  let at = 0;
  while (at < html.length && text.length < MAX_TEXT) {
    const open = html.indexOf("<", at);
    const words = html.slice(at, open < 0 ? html.length : open);
    if (words.trim() !== "") text += decodeHtmlAttribute(words.replace(/\s+/g, " "), false);
    else if (words !== "") text += " ";
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      at = close < 0 ? html.length : close + 3;
      continue;
    }
    const name = /^\/?([a-z][a-z0-9-]*)/i.exec(html.slice(open + 1, open + 40))?.[1]?.toLowerCase();
    if (name === undefined && html[open + 1] !== "!") {
      text += "<";
      at = open + 1;
      continue;
    }
    at = tagEnd(html, open + 1) + 1;
    if (name === undefined) continue;
    if (UNREAD.has(name) && html[open + 1] !== "/") {
      const close = html.slice(at).search(new RegExp(`</${name}\\b`, "i"));
      at = close < 0 ? html.length : at + close;
      continue;
    }
    // Two elements side by side are often a label and its value, set apart by their style.
    if (!IN_LINE.has(name)) text += "\n";
    else if (html[open + 1] !== "/" && html[open - 1] === ">") text += " ";
  }
  return text;
}

/**
 * What a page says: the lines of its file, and what it showed when that has words the file has not,
 * because its own script wrote them. Both are tidy, and what it showed is one long line.
 */
export function withShown(written: string, shown: string): string {
  const inFile = folded(written);
  const words = new Set(folded(shown).match(/[\p{L}\p{N}]+/gu));
  if ([...words].every((word) => inFile.includes(word))) return written;
  return [...written.split("\n").filter((line) => !shown.includes(line)), shown].join("\n");
}

export function textOfNote(node: MoorageNoteNode): string {
  if (node.type === "hardBreak") return "\n";
  const inside = node.text ?? (node.content ?? []).map(textOfNote).join("");
  return node.type === undefined || node.type === "text" ? inside : `${inside}\n`;
}

const BEFORE = 50;
const AFTER = 90;

/** The first place of the words in a text, with the line around it; null where it has none. */
export function foundIn(text: string, query: string): MoorageArtifactFound | null {
  const searched = folded(text);
  const words = folded(query).split(/\s+/).filter(Boolean);
  // Together as they were typed, else the longest of them that is there.
  const wanted = [words.join(" "), ...words.toSorted((a, b) => b.length - a.length)].find(
    (phrase) => phrase !== "" && searched.includes(phrase),
  );
  if (wanted === undefined) return null;
  const places = [...text.matchAll(wordsPattern(wanted))];
  const [first] = places;
  // A letter whose small form is longer is found in the folded text only.
  if (first === undefined) return null;
  const start = text.lastIndexOf("\n", first.index) + 1;
  const nextLine = text.indexOf("\n", first.index + first[0].length);
  const before = text.slice(start, first.index);
  const after = text.slice(first.index + first[0].length, nextLine < 0 ? undefined : nextLine);
  return {
    words: wanted,
    before: before.length <= BEFORE ? before : `…${before.slice(-BEFORE).replace(/^\S*\s/, "")}`,
    match: first[0],
    after: after.length <= AFTER ? after : `${after.slice(0, AFTER).replace(/\s\S*$/, "")}…`,
    places: places.length,
  };
}
