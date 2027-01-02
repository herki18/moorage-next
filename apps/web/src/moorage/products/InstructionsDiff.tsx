/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { diffLines } from "diff";

import { cn } from "~/lib/utils";
import { visibleText } from "@t3tools/shared/moorageVisibleText";

/**
 * The text in use and another one together: what goes, what comes, and what stays around it. In full
 * height, as a line further down that nobody scrolled to would be approved unread.
 */
export function InstructionsDiff({
  before,
  after,
}: {
  readonly before: string;
  readonly after: string;
}) {
  // A last line without a line break would count as changed when text follows it.
  const lines = diffLines(before && `${before}\n`, after && `${after}\n`)
    .flatMap((part) =>
      part.value
        .replace(/\n$/, "")
        .split("\n")
        .map((text) => ({ text, added: part.added, removed: part.removed })),
    )
    .map((line, position) => ({ ...line, position }));
  return (
    <div
      dir="auto"
      className="overflow-hidden rounded-lg border bg-background py-1.5 text-sm text-foreground"
    >
      {lines.map(({ text, added, removed, position }) => (
        <div
          key={position}
          className={cn(
            "flex gap-2 px-3 py-px",
            added && "bg-success/12",
            removed && "bg-destructive/12",
          )}
        >
          <span aria-hidden className="w-2 shrink-0 text-muted-foreground select-none">
            {added ? "+" : removed ? "\u2212" : ""}
          </span>
          <span className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
            {added ? <span className="sr-only">New: </span> : null}
            {removed ? <span className="sr-only">Goes away: </span> : null}
            {visibleText(text) || "\u00a0"}
          </span>
        </div>
      ))}
    </div>
  );
}
