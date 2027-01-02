const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/** Finds the words as they are written, in any case and with any space between them. */
export const wordsPattern = (words: string) =>
  new RegExp(words.trim().replace(SPECIAL, "\\$&").replace(/\s+/g, "\\s+"), "giu");

/** A copied text has other space between its paragraphs and cells than the page it comes from. */
const copiedPattern = (text: string) =>
  new RegExp(text.trim().replace(SPECIAL, "\\$&").replace(/\s+/g, "\\s*"), "gu");

/** Nobody reads these, and a match in them has no place on the page. */
const UNREAD = "script,style,template,noscript,textarea,select,option";
const IN_LINE = /^(?:inline|contents|ruby)/;

/** A page full of one letter would take long to mark, and nobody steps through that many. */
const MOST = 2_000;

/**
 * The places of the words in what an element shows. Words can cross bold text, and not paragraphs;
 * a text `copied` from it can, and is there letter for letter.
 */
export function findInElement(root: Element, words: string, copied = false): Array<Range> {
  const view = root.ownerDocument.defaultView;
  if (words.trim() === "" || view === null) return [];
  const pattern = copied ? copiedPattern(words) : wordsPattern(words);
  const places: Array<Range> = [];
  let text = "";
  let nodes: Array<{ readonly node: Text; readonly start: number }> = [];
  const spotAt = (offset: number, isEnd: boolean) => {
    const at = nodes.findLastIndex(({ start }) => (isEnd ? start < offset : start <= offset));
    const { node, start } = nodes[Math.max(0, at)]!;
    return [node, offset - start] as const;
  };
  const look = () => {
    for (const match of text.matchAll(pattern)) {
      if (places.length === MOST) break;
      const range = root.ownerDocument.createRange();
      range.setStart(...spotAt(match.index, false));
      range.setEnd(...spotAt(match.index + match[0].length, true));
      places.push(range);
    }
    text = "";
    nodes = [];
  };
  const endLine = () => {
    if (copied) text += "\n";
    else look();
  };
  const read = (element: Element, isCopied: boolean) => {
    for (const child of element.childNodes) {
      if (child.nodeType === 3 && isCopied) {
        nodes.push({ node: child as Text, start: text.length });
        text += (child as Text).data;
      }
      if (child.nodeType !== 1) continue;
      const inner = child as Element;
      if (inner.matches(UNREAD)) continue;
      if (inner.localName === "br") {
        endLine();
        continue;
      }
      const { display, visibility, userSelect } = view.getComputedStyle(inner);
      // A copy leaves out what the page does not show or let anyone select.
      if (copied && display === "none") continue;
      const inLine = IN_LINE.test(display);
      if (!inLine) endLine();
      read(inner, !copied || (visibility === "visible" && userSelect !== "none"));
      if (!inLine) endLine();
    }
  };
  read(root, true);
  look();
  return places;
}
