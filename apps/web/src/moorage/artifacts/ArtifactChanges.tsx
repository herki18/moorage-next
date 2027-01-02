/* oxlint-disable react/no-array-index-key -- The changes of one reading, and their parts, never move. */
/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { type TextChange, textChanges } from "@t3tools/client-runtime/text-changes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageArtifact } from "@t3tools/contracts/moorageArtifacts";
import { Suspense, use, useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { readFile } from "./files";
import { passageReader } from "./passages";

const SHOWN_AT_FIRST = 12;

type Read = { readonly changes: ReadonlyArray<TextChange> | null; readonly isSameFile: boolean };

async function readChanges(
  environmentId: EnvironmentId,
  before: MoorageArtifact,
  after: MoorageArtifact,
): Promise<Read | "unreadable"> {
  const [readBefore, readAfter] = [passageReader(before.file), passageReader(after.file)];
  const [old, now] = await Promise.all(
    [before, after].map((artifact) => readFile({ environmentId, artifact })),
  );
  if (!old || !now || readBefore === null || readAfter === null) return "unreadable";
  const [was, is] = await Promise.all([old.text(), now.text()]);
  return {
    changes: textChanges(await readBefore(old), await readAfter(now)),
    isSameFile: was === is,
  };
}

const countOf = (changes: ReadonlyArray<TextChange>) =>
  (["changed", "added", "removed"] as const)
    .map((is) => [changes.filter((change) => change.is === is).length, is] as const)
    .filter(([count]) => count > 0)
    .map(([count, is]) => `${count} ${is === "removed" ? "taken out" : is}`)
    .join(", ");

function Change({ parts, isHeading }: Pick<TextChange, "parts" | "isHeading">) {
  return (
    <p
      dir="auto"
      className={cn(
        "text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]",
        isHeading && "font-semibold",
      )}
    >
      {parts.map(({ text, is }, position) =>
        is === undefined ? (
          <span key={position}>{text}</span>
        ) : is === "added" ? (
          <ins key={position} className="rounded-xs bg-success/16 no-underline [del+&]:ms-1">
            {text}
          </ins>
        ) : (
          <del key={position} className="rounded-xs bg-destructive/12 text-muted-foreground">
            {text}
          </del>
        ),
      )}
    </p>
  );
}

function Changes({ read }: { readonly read: Promise<Read | "unreadable"> }) {
  const result = use(read);
  const [all, setAll] = useState(false);
  if (result === "unreadable")
    return <p className="text-sm text-muted-foreground">The two versions could not be read.</p>;
  const { changes, isSameFile } = result;
  if (changes === null)
    return <p className="text-sm text-muted-foreground">Almost everything is different.</p>;
  if (changes.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        {isSameFile
          ? "The two versions are the same."
          : "The words are the same. What changed is how it looks or works."}
      </p>
    );
  const shown = all ? changes : changes.slice(0, SHOWN_AT_FIRST);
  return (
    <>
      <p className="text-xs text-muted-foreground">{countOf(changes)}</p>
      <ol className="mt-2 flex flex-col gap-2">
        {shown.map((change, position) => (
          <li key={position} className="flex flex-col gap-1">
            {change.under !== null &&
            !change.isHeading &&
            change.under !== shown[position - 1]?.under ? (
              <p dir="auto" className="pt-2 text-xs font-medium text-muted-foreground">
                {change.under}
              </p>
            ) : null}
            <div
              className={cn(
                "border-l-2 pl-3",
                change.is === "added"
                  ? "border-success"
                  : change.is === "removed"
                    ? "border-destructive"
                    : "border-border",
              )}
            >
              <Change {...change} />
            </div>
          </li>
        ))}
      </ol>
      {shown.length < changes.length ? (
        <Button size="sm" variant="outline" className="mt-3" onClick={() => setAll(true)}>
          Show all {changes.length} changes
        </Button>
      ) : null}
    </>
  );
}

/** The words that differ between two versions. Nothing for files that have no words to compare. */
export function ArtifactChanges({
  environmentId,
  before,
  after,
}: {
  readonly environmentId: EnvironmentId;
  readonly before: MoorageArtifact;
  readonly after: MoorageArtifact;
}) {
  const [read] = useState(() =>
    readChanges(environmentId, before, after).catch(() => "unreadable" as const),
  );
  if (passageReader(before.file) === null || passageReader(after.file) === null) return null;
  return (
    <section aria-label="What changed" className="mt-3 border-b pb-4">
      <h3 className="text-sm font-semibold">What changed</h3>
      <Suspense
        fallback={
          <p role="status" className="text-sm text-muted-foreground">
            Comparing…
          </p>
        }
      >
        <Changes read={read} />
      </Suspense>
    </section>
  );
}
