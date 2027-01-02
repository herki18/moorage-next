/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MessageSquareIcon } from "lucide-react";
import type { ComponentProps, KeyboardEvent, MouseEvent } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useEnvironmentQuery } from "~/state/query";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactPicture } from "./ArtifactPicture";
import { artifactsEnvironment } from "./data";
import { labelOf, type Artifact } from "./kinds";
import { Marked, Snippet } from "./Marked";

const DAYS = ["Today", "Yesterday", "Earlier"] as const;

const midnight = (daysAgo: number) => {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - daysAgo);
  return day.getTime();
};

/**
 * The day each row stands under. The list goes by number, and a file kept long after it was made has
 * a high one: it stands with the newer ones below it, so each day has one heading.
 */
function byDay(artifacts: ReadonlyArray<Artifact>) {
  const starts = [midnight(0), midnight(1), -Infinity];
  const groups = DAYS.map((day) => ({ day, rows: [] as Array<Artifact> }));
  let at = DAYS.length - 1;
  for (const artifact of artifacts.toReversed()) {
    const made = Date.parse(artifact.madeAt);
    at = Math.min(
      at,
      starts.findIndex((start) => made >= start),
    );
    groups[at]!.rows.unshift(artifact);
  }
  return groups.filter(({ rows }) => rows.length > 0);
}

/** The listed artifact that is open: a list shows the newest version, and any of them can be. */
function useListedNumber(
  environmentId: EnvironmentId,
  number: number | undefined,
  artifacts: ReadonlyArray<Artifact>,
) {
  const isListed = artifacts.some((entry) => entry.number === number);
  const { data } = useEnvironmentQuery(
    number === undefined || isListed
      ? null
      : artifactsEnvironment.artifact({ environmentId, input: { number } }),
  );
  return isListed
    ? number
    : artifacts.find((entry) => data?.versions?.some((version) => version.number === entry.number))
        ?.number;
}

/** The arrow keys go to the row above or below, and open it where that leaves the list in sight. */
function moveByKey(event: KeyboardEvent<HTMLElement>, opens: boolean) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step === 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-artifact]")];
  const next = rows[rows.indexOf(event.target as HTMLElement) + step];
  event.preventDefault();
  next?.focus();
  if (opens) next?.click();
}

async function chooseTab(event: MouseEvent, onOpenInTab: () => void) {
  const api = readLocalApi();
  if (!api) return;
  event.preventDefault();
  const chosen = await api.contextMenu.show(
    [{ id: "tab", label: "Open in a new tab" }],
    { x: event.clientX, y: event.clientY },
    contextMenuSourceOf(event),
  );
  if (chosen === "tab") onOpenInTab();
}

/** The artifacts beside the one that is open: whole titles, and what each waits for. */
export function ArtifactSideList({
  environmentId,
  artifacts,
  texts = [],
  words = "",
  open,
  arrowsOpen = false,
  onOpen,
  onOpenInTab,
  dragOf,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifacts: ReadonlyArray<Artifact>;
  /** What the words of a search find in the text, after those they find by title. */
  readonly texts?: ReadonlyArray<Artifact>;
  readonly words?: string;
  readonly open: number | undefined;
  readonly arrowsOpen?: boolean;
  readonly onOpen: (artifact: Artifact) => void;
  /** Keeps the open one and opens another tab: Ctrl or Cmd with a click, a middle click, a menu. */
  readonly onOpenInTab?: (artifact: Artifact) => void;
  readonly dragOf?: (
    artifact: Artifact,
  ) => Pick<ComponentProps<"button">, "draggable" | "onDragStart">;
}) {
  const selected = useListedNumber(environmentId, open, [...artifacts, ...texts]);
  const groups =
    words === ""
      ? byDay(artifacts).map(({ day, rows }) => ({ name: day, rows }))
      : [
          { name: "In the title", rows: artifacts },
          { name: "In the text", rows: texts },
        ].filter(({ rows }) => rows.length > 0);
  return (
    <div className="px-1.5 pb-2" onKeyDown={(event) => moveByKey(event, arrowsOpen)}>
      {groups.map(({ name, rows }) => (
        <section key={name} aria-label={name}>
          <h3 className="px-2 pt-3 pb-1 text-xs text-muted-foreground">{name}</h3>
          {rows.map((artifact) => {
            const { number, title, version, openComments = 0, found } = artifact;
            return (
              <button
                key={number}
                type="button"
                {...dragOf?.(artifact)}
                data-artifact={number}
                aria-current={number === selected ? "true" : undefined}
                onClick={(event) =>
                  onOpenInTab && (event.metaKey || event.ctrlKey)
                    ? onOpenInTab(artifact)
                    : onOpen(artifact)
                }
                onAuxClick={(event) => {
                  if (event.button === 1) onOpenInTab?.(artifact);
                }}
                onContextMenu={
                  onOpenInTab && ((event) => void chooseTab(event, () => onOpenInTab(artifact)))
                }
                className={cn(
                  "flex w-full min-w-0 items-start gap-2.5 rounded-md px-2 py-1.5 text-left outline-none [contain-intrinsic-block-size:auto_48px] [content-visibility:auto] hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  number === selected && "bg-accent hover:bg-accent",
                )}
              >
                <ArtifactPicture
                  environmentId={environmentId}
                  artifact={artifact}
                  className="mt-0.5 h-6 w-9.5 shrink-0 rounded-sm border"
                />
                <span className="min-w-0 flex-1">
                  <span
                    dir="auto"
                    className="line-clamp-2 text-sm leading-tight [overflow-wrap:anywhere]"
                  >
                    <Marked text={title} words={words} />
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {labelOf(artifact)} · <ArtifactAge at={artifact.madeAt} />
                    {version !== undefined && version > 1 ? ` · Version ${version}` : null}
                    {openComments > 0 ? (
                      <span className="whitespace-nowrap">
                        {" · "}
                        <MessageSquareIcon
                          role="img"
                          aria-label={openComments === 1 ? "Open comment:" : "Open comments:"}
                          className="inline size-3 align-[-0.125em]"
                        />{" "}
                        {openComments}
                      </span>
                    ) : null}
                    {artifact.kind === "snap" && artifact.fixed === null ? (
                      <span className="font-medium text-warning-foreground"> · Open</span>
                    ) : null}
                    {words !== "" && found && found.places > 1 ? (
                      <span className="whitespace-nowrap"> · {found.places} places</span>
                    ) : null}
                  </span>
                  {words !== "" && found ? (
                    <span
                      dir="auto"
                      className="mt-1 line-clamp-3 text-xs leading-snug [overflow-wrap:anywhere]"
                    >
                      <Snippet found={found} />
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}
