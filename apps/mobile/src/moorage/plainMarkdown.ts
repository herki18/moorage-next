/**
 * Plain text as Markdown that draws the same words. Names of Work Items and what joins them stay as
 * they are, so that the pills are found in it. A `]` gets no escape, as `\[ \]` is a formula, and
 * an address is no link, as it would take the next escape for a part of itself.
 */
export const plainMarkdown = (text: string) =>
  text
    .replace(/[\\`*_[<>~$|!]/g, "\\$&")
    .replace(/&(?=[#\w])/g, "\\&")
    .replace(/:(?=\/\/)/g, "\\:")
    .replace(/\b(www)\./gi, "$1\\.")
    .replace(/^[ \t]+/gm, "")
    .replace(/^[#+=:-]/gm, "\\$&")
    .replace(/^(\d+)([.)])/gm, "$1\\$2");
