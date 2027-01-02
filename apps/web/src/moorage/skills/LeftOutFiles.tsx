import { msg, T } from "gt-react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { cn } from "~/lib/utils";
import type { LeftOutReason } from "./importFiles";

export const LEFT_OUT: Record<LeftOutReason, string> = {
  outside: msg("outside the skill's folder"),
  name: msg("its name starts with a dot, or some computers do not allow it"),
  second: msg("a skill has only one SKILL.md, at its top"),
  "too-large": msg("larger than 1 MB"),
  unreadable: msg("could not be read"),
  twice: msg("the same name twice, apart from capitals"),
};

/** The files a skill can't hold. Those it names come first, for it may not work without them. */
export function LeftOutFiles({
  files,
}: {
  readonly files: ReadonlyArray<{ readonly path: string; readonly why: string; named: boolean }>;
}) {
  if (files.length === 0) return null;
  const sorted = files.toSorted((left, right) => Number(right.named) - Number(left.named));
  const missed = files.filter(({ named }) => named).length;
  return (
    <Alert variant={missed > 0 ? "warning" : "default"} size="compact">
      <AlertTitle>
        <T>These do not come along</T>
      </AlertTitle>
      <AlertDescription>
        <p>
          {missed > 0 ? (
            <T>The skill mentions some of them, so parts of it may not work.</T>
          ) : (
            <T>The skill does not mention them, but may still need them.</T>
          )}
        </p>
        <ul className="max-h-32 overflow-y-auto">
          {sorted.map(({ path, why, named }) => (
            <li key={`${path}\n${why}`} className={cn("wrap-anywhere", named && "font-medium")}>
              <span className="font-mono">{path}</span>: {why}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
