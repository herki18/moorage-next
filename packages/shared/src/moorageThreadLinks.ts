import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  hostedThreadLink,
  type ParsedThreadLinks,
  parseThreadLinkHref,
  parseThreadLinks,
} from "./threadLinks.ts";

const THREAD_PAGE =
  /https?:\/\/[^\s/<>()[\]]+\/threads\/[A-Za-z0-9_%.-]+\/[A-Za-z0-9_%.-]*[A-Za-z0-9_%-]/g;

/**
 * Moorage Next copies thread links with its own address, which T3 Code's Markdown reader can't tell
 * from any other website. This finds those of `known` threads too: it reads a copy of the text that
 * has them as T3 Code writes them, and gives their places in the text itself, which stays as it is.
 */
export function readOwnThreadLinks(
  text: string,
  known: (ref: ScopedThreadRef) => boolean,
): ParsedThreadLinks {
  /** Where each rewritten link ends in the copy, and how much longer the text is from there on. */
  const shifts: Array<{ readonly end: number; readonly by: number }> = [];
  let by = 0;
  const copy = text.replace(THREAD_PAGE, (href, offset: number) => {
    const link = parseThreadLinkHref(href, [href]);
    if (link === null || link.environmentId === null) return href;
    const ref = { environmentId: link.environmentId, threadId: link.threadId };
    if (!known(ref)) return href;
    const hosted = hostedThreadLink(ref);
    const end = offset - by + hosted.length;
    by += href.length - hosted.length;
    shifts.push({ end, by });
    return hosted;
  });
  const inText = (position: number) =>
    position + (shifts.findLast(({ end }) => end <= position)?.by ?? 0);

  const task = parseThreadLinks(copy);
  let step = task.next();
  while (!step.done) step = task.next();
  return {
    markdown: text,
    spans: step.value.spans.map((span) => ({
      ...span,
      start: inText(span.start),
      end: inText(span.end),
    })),
  };
}
