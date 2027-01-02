/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageArtifact, MoorageArtifactVersion } from "@t3tools/contracts/moorageArtifacts";
import { ChevronDownIcon, ColumnsIcon, XIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { useEnvironmentQuery } from "~/state/query";
import { ArtifactAge } from "./ArtifactAge";
import { artifactsEnvironment } from "./data";

const ArtifactContent = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./ArtifactContent").then((module) => ({ default: module.ArtifactContent })),
  ),
);

/** One version beside the other, read by its number. */
function Side({
  environmentId,
  version,
  shown,
  onEscape,
}: {
  readonly environmentId: EnvironmentId;
  readonly version: MoorageArtifactVersion;
  /** Already read: the one that is open. */
  readonly shown: MoorageArtifact | null;
  readonly onEscape: () => void;
}) {
  const { data, error } = useEnvironmentQuery(
    artifactsEnvironment.artifact({ environmentId, input: { number: version.number } }),
  );
  const artifact = shown ?? data;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        Version {version.version} · <ArtifactAge at={version.madeAt} full />
      </p>
      {artifact === null ? (
        <div role="status" className="flex h-40 items-center rounded-lg border p-4 text-sm">
          {error ?? "Loading…"}
        </div>
      ) : (
        <Suspense fallback={<div className="h-40" />}>
          <div className="overflow-hidden rounded-lg border">
            <ArtifactContent
              key={artifact.number}
              environmentId={environmentId}
              artifact={artifact}
              list={[]}
              onEscape={onEscape}
            />
          </div>
        </Suspense>
      )}
    </div>
  );
}

const openCount = ({ openComments = 0 }: MoorageArtifactVersion) =>
  openComments === 0 ? "" : `${openComments} open ${openComments === 1 ? "comment" : "comments"}`;

/** Which version is open and how many there are; each opens, and any other can stand beside it. */
export function ArtifactVersionMenu({
  artifact,
  onOpen,
  onCompare,
}: {
  readonly artifact: MoorageArtifact;
  readonly onOpen: (number: number) => void;
  readonly onCompare: (number: number) => void;
}) {
  const versions = artifact.versions ?? [];
  const at = versions.findIndex(({ number }) => number === artifact.number);
  const open = versions[at];
  if (open === undefined || versions.length < 2) return null;
  const newest = versions.length - 1;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="sm" variant="ghost" className="shrink-0" />}
        aria-label={`Version ${open.version} of ${versions.length}`}
      >
        <span className="tabular-nums">
          {at === newest ? `Version ${open.version}` : `${open.version} of ${versions.length}`}
        </span>
        <ChevronDownIcon className="text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup value={artifact.number} onValueChange={(number: number) => onOpen(number)}>
          {versions.toReversed().map((version) => (
            <MenuRadioItem key={version.number} value={version.number} closeOnClick>
              <span className="flex items-baseline gap-2">
                Version {version.version}
                <span className="text-xs text-muted-foreground">
                  <ArtifactAge at={version.madeAt} />
                  {version.removedAt === null ? null : " · in the bin"}
                  {openCount(version) && ` · ${openCount(version)}`}
                </span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onClick={() => onCompare(versions[at === 0 ? 1 : at - 1]!.number)}>
          <ColumnsIcon />
          Compare with version {versions[at === 0 ? 1 : at - 1]!.version}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** Another version beside the open one, in the place of the artifact. */
export function ArtifactCompare({
  environmentId,
  artifact,
  other: otherNumber,
  onCompare,
  onEscape,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly other: number;
  /** Null stops comparing. */
  readonly onCompare: (number: number | null) => void;
  readonly onEscape: () => void;
}) {
  const versions = artifact.versions ?? [];
  const current = versions.find(({ number }) => number === artifact.number);
  const other = versions.find(({ number }) => number === otherNumber);
  if (current === undefined || other === undefined) return null;
  return (
    <section aria-label="Compare versions" className="shrink-0 px-4 py-3">
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        Beside it:
        {versions
          .filter((version) => version.number !== artifact.number)
          .map((version) => (
            <Button
              key={version.number}
              size="xs"
              variant={version.number === other.number ? "outline" : "ghost-muted"}
              aria-label={`Version ${version.version}`}
              aria-pressed={version.number === other.number}
              onClick={() => onCompare(version.number)}
            >
              {version.version}
            </Button>
          ))}
        <Button size="sm" variant="ghost-muted" className="ml-auto" onClick={() => onCompare(null)}>
          <XIcon />
          Stop comparing
        </Button>
      </div>
      <div className="mt-3 grid grid-cols-1 gap-4 @3xl/item:grid-cols-2">
        {[other, current]
          .toSorted((a, b) => a.version - b.version)
          .map((version) => (
            <Side
              key={version.number}
              environmentId={environmentId}
              version={version}
              shown={version.number === artifact.number ? artifact : null}
              onEscape={onEscape}
            />
          ))}
      </div>
    </section>
  );
}
