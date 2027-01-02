import type { Passage } from "@t3tools/client-runtime/text-changes";
import { filePreviewKind } from "@t3tools/shared/filePreview";

/** A longer text takes too long to compare while the person waits. */
const MAX_TEXT_BYTES = 2_000_000;
/** What no reader sees. */
const UNSEEN = "script, style, template, noscript, head, [hidden]";
/** These stand inside a line; every other element starts a line of its own. */
const IN_LINE = new Set(
  "a abbr b bdi bdo cite code data del dfn em font i ins kbd label mark q s samp small span strong sub sup textpath time tspan u var wbr".split(
    " ",
  ),
);

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();

/** The words of a page, one passage for each block. Nothing in the page runs or loads. */
function passagesOfPage(html: string): ReadonlyArray<Passage> {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  for (const unseen of body.querySelectorAll(UNSEEN)) unseen.remove();
  const passages: Array<Passage> = [];
  let line = "";
  const end = (isHeading: boolean) => {
    const text = tidy(line);
    if (text) passages.push({ text, ...(isHeading && { isHeading: true }) });
    line = "";
  };
  const read = (node: Node, isHeading: boolean) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) line += child.nodeValue ?? "";
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const name = child.nodeName.toLowerCase();
      // A table's row stays together, so a changed cell has its row's name beside it.
      if (name === "td" || name === "th") {
        if (line.trim()) line += " · ";
        read(child, isHeading);
        continue;
      }
      if (IN_LINE.has(name)) {
        // Two elements side by side are often a label and its value, set apart by their style.
        if (child.previousSibling?.nodeType === Node.ELEMENT_NODE) line += " ";
        read(child, isHeading);
        continue;
      }
      end(isHeading);
      const startsHeading = isHeading || /^h[1-6]$/.test(name);
      read(child, startsHeading);
      end(startsHeading);
    }
  };
  read(body, false);
  end(false);
  return passages;
}

const passagesOfText = (text: string, isMarkdown: boolean): ReadonlyArray<Passage> =>
  text
    .split(/\r?\n/)
    .flatMap((line) =>
      line.trim() === ""
        ? []
        : isMarkdown && /^#{1,6}\s/.test(line)
          ? [{ text: line.replace(/^#+\s+/, ""), isHeading: true }]
          : [{ text: line }],
    );

type Named = Pick<File, "name"> & { readonly mimeType: string; readonly sizeBytes: number };

/** How a file's words are read for comparing; null for one that has none to read. */
export function passageReader(
  file: Named | null,
): ((bytes: File) => Promise<ReadonlyArray<Passage>>) | null {
  if (file === null) return null;
  const kind = filePreviewKind(file, { richDocuments: false });
  if (kind === "html") return async (bytes) => passagesOfPage(await bytes.text());
  if ((kind !== "markdown" && kind !== "text") || file.sizeBytes > MAX_TEXT_BYTES) return null;
  return async (bytes) => passagesOfText(await bytes.text(), kind === "markdown");
}
