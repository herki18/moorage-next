/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { findInElement } from "@t3tools/shared/findText";
import { htmlRenderFindMessage, readHtmlRenderFound } from "@t3tools/shared/htmlRender";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { observeResize } from "~/lib/observeResize";

/** How long a page that grows while it loads is kept at the place, unless the person scrolls. */
const SETTLES_MS = 2_000;
const HIGHLIGHTS = `
::highlight(t3-artifact-found){background-color:var(--find-match-background);color:var(--find-match-foreground)}
::highlight(t3-artifact-found-now){background-color:oklch(0.774202 0.151946 74.331);color:oklch(0.216164 0.028283 77.423)}
`;

const framesIn = (area: HTMLElement) => [...area.querySelectorAll("iframe")];

/**
 * Goes to the words a search found in the artifact below, and from one place to the next. A page an
 * agent drew looks for them itself, as nothing can read inside its frame; the rest is the app's own.
 */
export function ArtifactFind({
  words,
  scroller,
}: {
  readonly words: string;
  /** What scrolls the artifact. */
  readonly scroller: HTMLElement | null;
}) {
  const [at, setAt] = useState(0);
  const [total, setTotal] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the words in what the artifact drew, which is a frame or the document itself, and scrolls to one
  useEffect(() => {
    const area = scroller?.querySelector<HTMLElement>("[data-artifact-content]");
    if (!scroller || !area) return;
    const view = scroller.ownerDocument.defaultView ?? window;
    const highlights = view.CSS.highlights;
    let target: { readonly top: () => number; readonly until: number } | null = null;
    const show = () => {
      if (target === null || performance.now() > target.until) return;
      const top = target.top() - scroller.getBoundingClientRect().top;
      scroller.scrollTop += top - scroller.clientHeight / 3;
    };
    const goTo = (top: () => number) => {
      target = { top, until: performance.now() + SETTLES_MS };
      show();
    };

    const ask = (frame: HTMLIFrameElement) =>
      frame.contentWindow?.postMessage(htmlRenderFindMessage(words, at), "*");
    const onMessage = (event: MessageEvent) => {
      const found = readHtmlRenderFound(event.data);
      if (found === undefined) return;
      const frame = framesIn(area).find((entry) => entry.contentWindow === event.source);
      if (frame === undefined) return;
      if (found === "ready") return ask(frame);
      if (found.words !== words) return;
      setTotal(found.total);
      if (found.total === 0) return;
      goTo(() => {
        const box = frame.getBoundingClientRect();
        // A page with a width of its own is drawn smaller than it is laid out.
        return box.top + found.top * (box.height / Math.max(1, frame.offsetHeight));
      });
    };

    let last: Range | undefined;
    const look = () => {
      if (framesIn(area).length > 0) return;
      const places = findInElement(area, words).filter(
        (range) => range.getClientRects().length > 0,
      );
      const now = places[places.length === 0 ? 0 : at % places.length];
      if (view.Highlight && highlights) {
        highlights.set(
          "t3-artifact-found",
          new view.Highlight(...places.filter((place) => place !== now)),
        );
        highlights.set("t3-artifact-found-now", new view.Highlight(...(now ? [now] : [])));
      }
      setTotal(places.length === 0 ? null : places.length);
      // What is drawn again keeps the place the person went to, or scrolled away from.
      if (now && last === undefined) {
        now.startContainer.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
        goTo(() => now.getBoundingClientRect().top);
      }
      last = now ?? last;
    };
    let frameRequest = 0;
    const lookSoon = () => {
      frameRequest ||= view.requestAnimationFrame(() => {
        frameRequest = 0;
        look();
      });
    };
    const drawn = new view.MutationObserver(lookSoon);
    drawn.observe(area, { childList: true, subtree: true, characterData: true });
    const stopWatching = observeResize(area, show);
    const letGo = () => (target = null);
    view.addEventListener("message", onMessage);
    scroller.addEventListener("wheel", letGo, { passive: true });
    scroller.addEventListener("pointerdown", letGo);
    for (const frame of framesIn(area)) ask(frame);
    look();
    return () => {
      drawn.disconnect();
      stopWatching();
      view.cancelAnimationFrame(frameRequest);
      view.removeEventListener("message", onMessage);
      scroller.removeEventListener("wheel", letGo);
      scroller.removeEventListener("pointerdown", letGo);
      highlights?.delete("t3-artifact-found");
      highlights?.delete("t3-artifact-found-now");
      for (const frame of framesIn(area))
        frame.contentWindow?.postMessage(htmlRenderFindMessage("", 0), "*");
    };
  }, [scroller, words, at]);

  // Nothing to say until something looked, and a viewer that shows only a part may not have it.
  if (total === null) return null;
  const step = (by: number) => setAt((at + by + total) % total);
  return (
    <div
      role="search"
      aria-label="Places in this artifact"
      className="flex min-h-8 shrink-0 items-center gap-0.5 border-b bg-muted/60 pr-2 pl-4 text-xs"
    >
      <style>{HIGHLIGHTS}</style>
      <p role="status" className="min-w-0 flex-1 truncate">
        {total === 0
          ? `“${words}” is in a part that is not shown`
          : `“${words}” · ${(at % total) + 1} of ${total}`}
      </p>
      {total < 2 ? null : (
        <>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Previous place"
            onClick={() => step(-1)}
          >
            <ArrowUpIcon />
          </Button>
          <Button size="icon-xs" variant="ghost" aria-label="Next place" onClick={() => step(1)}>
            <ArrowDownIcon />
          </Button>
        </>
      )}
    </div>
  );
}
