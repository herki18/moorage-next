import { findInElement } from "@t3tools/shared/findText";
import { expect, it } from "vite-plus/test";

const PAGE = `
  <h2>Which photos?</h2>
  <label><input type="radio" /> Only <b>chosen</b> ones</label><label><input type="radio" /> All</label>
  <p style="display: none">A hidden part.</p>
  <p>Shown <span style="visibility: hidden">hidden</span><i style="user-select: none">1</i> again.</p>
  <script>const no = "Only chosen ones";</script>
  <p>Only chosen ones, as a photo can show where you live.</p>
`;

/** What a citation of the whole page holds, as the browser makes it. */
function copyAll(page: HTMLElement) {
  const selection = document.getSelection()!;
  selection.selectAllChildren(page);
  const text = selection.toString().trim();
  selection.removeAllRanges();
  return text;
}

it("finds words within a paragraph, and a copied text across several", () => {
  const page = document.createElement("div");
  page.innerHTML = PAGE;
  document.body.append(page);
  using _page = { [Symbol.dispose]: () => page.remove() };
  for (const label of page.querySelectorAll("label")) label.style.display = "block";
  const found = (words: string, copied?: boolean) =>
    findInElement(page, words, copied).map((range) => range.toString().replace(/\s+/g, " "));

  expect(found("only chosen")).toEqual(["Only chosen", "Only chosen"]);
  expect(found("photos? only chosen")).toEqual([]);
  const copied = copyAll(page);
  expect(copied).toContain("photos?");
  expect(copied).not.toContain("hidden");
  expect(found(copied)).toEqual([]);
  expect(found(copied, true)).toHaveLength(1);
  // Copied words are there letter for letter.
  expect(found("only chosen", true)).toEqual([]);
});
