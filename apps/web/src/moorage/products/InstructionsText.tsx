/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { cn } from "~/lib/utils";
import { visibleText } from "@t3tools/shared/moorageVisibleText";

/** Instructions word for word, to read. */
export function InstructionsText({
  text,
  className,
}: {
  readonly text: string;
  readonly className?: string;
}) {
  return text === "" ? (
    <p className="text-sm text-muted-foreground">No instructions.</p>
  ) : (
    <div
      dir="auto"
      className={cn(
        "overflow-y-auto rounded-lg border bg-muted/40 px-3 py-2 text-sm wrap-anywhere whitespace-pre-wrap",
        className,
      )}
    >
      {visibleText(text)}
    </div>
  );
}
