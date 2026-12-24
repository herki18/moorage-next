import { T } from "gt-react";
import { FolderGitIcon } from "lucide-react";

import { MenuGroupLabel, MenuRadioItem } from "~/components/ui/menu";
import { MiddleTruncate } from "~/components/ui/middle-truncate";
import { SelectGroupLabel, SelectItem } from "~/components/ui/select";
import { type ContinueInSeed, continueInValue } from "./freshFolders";

function SeedContent({ seed }: { readonly seed: ContinueInSeed }) {
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <FolderGitIcon className="mt-1 size-3 shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span className="min-w-0 truncate">{seed.title}</span>
        {seed.branch ? (
          <span className="min-w-0 text-xs text-muted-foreground">
            <MiddleTruncate value={seed.branch} />
          </span>
        ) : null}
      </span>
    </span>
  );
}

/** Other threads' folders in the Workspace menu, for a new thread to continue in. */
export function ContinueInMenuItems({
  seeds,
  disabled,
}: {
  readonly seeds: ReadonlyArray<ContinueInSeed>;
  readonly disabled: boolean;
}) {
  if (seeds.length === 0) return null;
  return (
    <>
      <MenuGroupLabel>
        <T>Continue in</T>
      </MenuGroupLabel>
      {seeds.map((seed) => (
        <MenuRadioItem
          key={seed.worktreePath}
          disabled={disabled}
          value={continueInValue(seed)}
          closeOnClick
        >
          <SeedContent seed={seed} />
        </MenuRadioItem>
      ))}
    </>
  );
}

export function ContinueInSelectItems({
  seeds,
}: {
  readonly seeds: ReadonlyArray<ContinueInSeed>;
}) {
  if (seeds.length === 0) return null;
  return (
    <>
      <SelectGroupLabel>
        <T>Continue in</T>
      </SelectGroupLabel>
      {seeds.map((seed) => (
        <SelectItem key={seed.worktreePath} value={continueInValue(seed)}>
          <SeedContent seed={seed} />
        </SelectItem>
      ))}
    </>
  );
}
