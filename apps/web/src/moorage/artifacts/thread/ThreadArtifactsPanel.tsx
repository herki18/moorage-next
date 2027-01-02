/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { PackageIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useDebouncedValue } from "~/state/queries";
import type { MoorageSurface } from "../../panel/surface";
import { ArtifactSideList } from "../ArtifactSideList";
import { total, useArtifactList, useArtifactSearch } from "../data";
import { setListShown, useListShown } from "../listShown";
import { ListToggle } from "../ListToggle";
import { OpenArtifact } from "../OpenArtifact";
import { ReadMore } from "../ReadMore";
import { setCitedWords, useCitedWords } from "./citedWords";
import { dragArtifact, openArtifactInTab, openThreadArtifact } from "./openArtifact";
import { threadArtifactsPage } from "./threadArtifactsPage";

function ArtifactList({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;
  const { artifacts, counts, error, readMore, retry } = useArtifactList(environmentId, {
    threadId,
    newest: true,
  });
  if (counts === null)
    return (
      <div
        role="status"
        className="flex h-full flex-col items-start gap-3 bg-background p-4 text-sm text-muted-foreground"
      >
        {error ?? "Loading artifacts…"}
        {error === null ? null : (
          <Button size="sm" variant="outline" onClick={retry}>
            Retry
          </Button>
        )}
      </div>
    );
  const all = total(counts);
  if (all === 0)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-background p-6 text-center">
        <PackageIcon aria-hidden className="size-6 text-muted-foreground" />
        <p className="text-sm font-medium">Nothing here yet</p>
        <p className="max-w-60 text-sm text-balance text-muted-foreground">
          Pages, pictures and files from this thread show up here.
        </p>
      </div>
    );
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b py-1.5 pr-2 pl-4 text-sm">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{all}</span>
        <Button
          size="sm"
          variant="ghost-muted"
          onClick={() => void navigate(threadArtifactsPage(threadRef))}
        >
          Open in Artifacts
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <ArtifactSideList
          environmentId={environmentId}
          artifacts={artifacts}
          open={undefined}
          onOpen={(next) => openThreadArtifact(threadRef, next, surface.id)}
          onOpenInTab={(next) => openArtifactInTab(threadRef, next)}
          dragOf={(artifact) => dragArtifact(environmentId, artifact)}
        />
        {artifacts.length < all && error === null ? (
          <ReadMore key={artifacts.length} onNear={readMore} />
        ) : null}
      </ScrollArea>
    </div>
  );
}

/** Less than this has no room for the list and a readable artifact. */
const ROOM_FOR_BOTH = 640;

/** An open artifact with the thread's list on its left, or over it where there is no room. */
function ArtifactTab({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  const { environmentId, threadId } = threadRef;
  const [query, setQuery] = useState("");
  const words = useDebouncedValue(query.trim(), 200);
  const filter = { threadId, newest: true };
  const everything = useArtifactList(environmentId, filter);
  const found = useArtifactSearch(environmentId, filter, words);
  const [width, setWidth] = useState(0);
  const wide = width >= ROOM_FOR_BOTH;
  const shownBeside = useListShown();
  const [over, setOver] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const measure = (panel: HTMLDivElement) => {
    setWidth(panel.clientWidth);
    return observeResize(panel, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  const number = Number(surface.key);
  const cited = useCitedWords(threadRef, number);
  const [seen, setSeen] = useState({ number, click: cited?.click });
  // What the chat opens stands under a list that lies over it, so the list makes way.
  if (seen.number !== number || (cited !== null && seen.click !== cited.click)) {
    setSeen({ number, click: cited?.click ?? seen.click });
    setOver(false);
  }
  if (!Number.isSafeInteger(number) || number < 1)
    return <p className="p-4 text-sm text-muted-foreground">This artifact is gone.</p>;
  const isOver = !wide && over;
  const shown = wide ? shownBeside : over;
  const show = (next: boolean) => (wide ? setListShown(next) : setOver(next));
  const close = () => {
    setOver(false);
    // The button the list covered is there again once it is gone.
    requestAnimationFrame(() => toggle.current?.focus());
  };
  const open = (next: { readonly number: number; readonly title?: string }) =>
    openThreadArtifact(
      threadRef,
      everything.artifacts.find((entry) => entry.number === next.number) ?? next,
      surface.id,
    );
  return (
    <div ref={measure} className="relative flex h-full min-h-0 bg-background">
      {shown ? (
        <aside
          aria-label="Artifacts of this thread"
          className={cn(
            "flex min-h-0 flex-col bg-background",
            wide ? "w-64 shrink-0 border-r" : "absolute inset-0 z-10",
          )}
          onKeyDown={(event) => {
            if (!isOver || event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            close();
          }}
        >
          <div className="flex h-11 shrink-0 items-center gap-1 border-b px-2">
            {isOver ? (
              <span className="pl-2">
                <ListToggle shown onToggle={close} />
              </span>
            ) : null}
            <Input
              size="sm"
              autoFocus={isOver}
              aria-label="Find an artifact of this thread"
              placeholder="Find in titles and text"
              value={query}
              maxLength={200}
              onChange={(event) => {
                setQuery(event.target.value);
                // A search that starts now goes to its own words.
                setCitedWords(threadRef, null);
              }}
            />
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <ArtifactSideList
              environmentId={environmentId}
              artifacts={found.artifacts}
              texts={found.texts}
              words={words}
              open={number}
              arrowsOpen={wide}
              onOpen={(next) => {
                if (isOver) close();
                open(next);
              }}
              onOpenInTab={(next) => openArtifactInTab(threadRef, next)}
              dragOf={(artifact) => dragArtifact(environmentId, artifact)}
            />
            {found.all.length === 0 ? (
              <p role="status" className="px-4 py-3 text-sm text-muted-foreground">
                {found.error ?? (found.loading ? "Loading…" : "Nothing matches this search.")}
              </p>
            ) : null}
            {found.more && !found.loading && found.error === null ? (
              <ReadMore key={found.all.length} onNear={found.readMore} />
            ) : null}
          </ScrollArea>
        </aside>
      ) : null}
      <div className="min-w-0 flex-1" inert={isOver}>
        <OpenArtifact
          key={number}
          environmentId={environmentId}
          threadRef={threadRef}
          number={number}
          list={everything.artifacts}
          cited={cited}
          onCitedClose={() => setCitedWords(threadRef, null)}
          find={found.all.find((entry) => entry.number === number)?.found?.words}
          of={total(everything.counts ?? [])}
          listToggle={<ListToggle ref={toggle} shown={shown} onToggle={() => show(!shown)} />}
          onMove={open}
          onClose={() => useRightPanelStore.getState().closeSurface(threadRef, surface.id)}
        />
      </div>
    </div>
  );
}

/** The two Artifacts tabs of a thread's side panel: everything it holds, or one of them. */
export function ThreadArtifactsPanel({
  surface,
  threadRef,
}: {
  readonly surface: MoorageSurface;
  readonly threadRef: ScopedThreadRef;
}) {
  return surface.view === "artifacts" ? (
    <ArtifactList surface={surface} threadRef={threadRef} />
  ) : (
    <ArtifactTab surface={surface} threadRef={threadRef} />
  );
}
