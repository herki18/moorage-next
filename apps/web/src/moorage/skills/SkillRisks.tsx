import { LISTED_SKILL_RISKS, newSkillRisks } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { T, useGT } from "gt-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";

const SHOWN_AT_FIRST = 5;

interface Found {
  readonly text: string;
  readonly path: string;
}

/** Only ever text: an address here must not open by a click. */
function FoundItems({ found }: { readonly found: ReadonlyArray<Found> }) {
  return (
    <ul className="flex flex-col gap-1">
      {found.map(({ text, path }) => (
        <li key={text} className="flex flex-wrap items-baseline gap-x-2">
          <code dir="ltr" className="min-w-0 font-mono wrap-anywhere text-foreground">
            {text}
          </code>
          <span dir="ltr" className="min-w-0 font-mono text-muted-foreground wrap-anywhere">
            {path}
          </span>
        </li>
      ))}
    </ul>
  );
}

function FoundList({
  title,
  found,
}: {
  readonly title: string;
  readonly found: ReadonlyArray<Found>;
}) {
  const gt = useGT();
  if (found.length === 0) return null;
  const more = found.slice(SHOWN_AT_FIRST);
  return (
    <Alert variant="warning" size="compact">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <FoundItems found={found.slice(0, SHOWN_AT_FIRST)} />
        {more.length === 0 ? null : (
          <details>
            <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              {gt({ context: "found addresses or lines" })`${{ count: more.length }} more`}
            </summary>
            <div className="mt-1 flex max-h-64 flex-col gap-1 overflow-y-auto">
              <FoundItems found={more} />
              {found.length < LISTED_SKILL_RISKS ? null : (
                <p>
                  <T>There may be more in the files. The list ends here.</T>
                </p>
              )}
            </div>
          </details>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** What to read first in a suggestion. Says nothing where nothing is found: that proves nothing. */
export function SkillRisks({
  before,
  after,
}: {
  readonly before: ReadonlyArray<MoorageSkillFile>;
  readonly after: ReadonlyArray<MoorageSkillFile>;
}) {
  const gt = useGT();
  const { addresses, commands } = newSkillRisks(before, after);
  return (
    <>
      <FoundList
        title={gt`New lines that download or install something`}
        found={commands.map(({ line, path }) => ({ text: line, path }))}
      />
      <FoundList
        title={gt`New web addresses`}
        found={addresses.map(({ address, path }) => ({ text: address, path }))}
      />
    </>
  );
}
