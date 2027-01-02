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
import { ArtifactChanges } from "./ArtifactChanges";
import { artifactsEnvironment } from "./data";

const ArtifactContent = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./ArtifactContent").then((module) => ({ default: module.ArtifactContent })),
  ),
);

/** One version beside the other. */
function Side({
  environmentId,
  version,
  artifact,
  error,
  onEscape,
}: {
  readonly environmentId: EnvironmentId;
  readonly version: MoorageArtifactVersion;
  /** Null until it is read. */
  readonly artifact: MoorageArtifact | null;
  readonly error: string | null;
  readonly onEscape: () => void;
}) {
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

/** What a version was called, when that is not what the open one is called. */
const otherTitle = ({ title }: MoorageArtifactVersion, artifact: MoorageArtifact) =>
  title === artifact.title ? undefined : title;

/** Which version is open and how many there are; each opens, and any other can stand beside it. */
export function ArtifactVersionMenu({
  artifact,
  onOpen,
  onCompare,
}: {
  readonly artifact: MoorageArtifact;
  readonly onOpen: (version: MoorageArtifactVersion) => void;
  readonly onCompare: (number: number) => void;
}) {
  const versions = artifact.versions ?? [];
  const at = versions.findIndex(({ number }) => number === artifact.number);
  const open = versions[at];
  if (open === undefined || versions.length < 2) return null;
  const newest = versions.length - 1;
  const beside = versions[at === 0 ? 1 : at - 1]!;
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
        <MenuRadioGroup
          value={artifact.number}
          onValueChange={(number: number) =>
            onOpen(versions.find((version) => version.number === number)!)
          }
        >
          {versions.toReversed().map((version) => (
            <MenuRadioItem key={version.number} value={version.number} closeOnClick>
              <span className="flex max-w-72 flex-col">
                <span className="flex items-baseline gap-2">
                  Version {version.version}
                  <span className="text-xs text-muted-foreground">
                    <ArtifactAge at={version.madeAt} />
                    {version.removedAt === null ? null : " · in the bin"}
                    {openCount(version) && ` · ${openCount(version)}`}
                  </span>
                </span>
                {otherTitle(version, artifact) ? (
                  <span dir="auto" className="truncate text-xs text-muted-foreground">
                    {version.title}
                  </span>
                ) : null}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onClick={() => onCompare(beside.number)}>
          <ColumnsIcon />
          {at === 0 ? "See what changed in" : "See what changed since"} version {beside.version}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** What changed between the open version and another, and the two side by side, in its place. */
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
  const { data, error } = useEnvironmentQuery(
    artifactsEnvironment.artifact({ environmentId, input: { number: otherNumber } }),
  );
  if (current === undefined || other === undefined) return null;
  const sides = [
    { version: other, artifact: data },
    { version: current, artifact },
  ].toSorted((a, b) => a.version.version - b.version.version);
  const [before, after] = sides.map((side) => side.artifact);
  return (
    <section aria-label="Compare versions" className="shrink-0 px-4 py-3">
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        Compare version {current.version} with:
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
      {before && after ? (
        <ArtifactChanges
          key={`${before.number}:${after.number}`}
          environmentId={environmentId}
          before={before}
          after={after}
        />
      ) : null}
      <div className="mt-3 grid grid-cols-1 gap-4 @3xl/item:grid-cols-2">
        {sides.map((side) => (
          <Side
            key={side.version.number}
            environmentId={environmentId}
            {...side}
            error={error}
            onEscape={onEscape}
          />
        ))}
      </div>
    </section>
  );
}
