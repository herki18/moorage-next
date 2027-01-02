import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { hostedThreadLink, parseThreadLinkHref } from "./threadLinks.ts";

const THREAD_PAGE =
  /https?:\/\/[^\s/<>()[\]]+\/threads\/[A-Za-z0-9_%.-]+\/[A-Za-z0-9_%.-]*[A-Za-z0-9_%-]/g;

/**
 * Moorage Next copies thread links with its own address, which T3 Code's Markdown reader can't tell
 * from any other website. This writes those of `known` threads the way it reads, and `restore` puts
 * back the ones that stay links.
 */
export function readableThreadLinks(text: string, known: (ref: ScopedThreadRef) => boolean) {
  const written = new Map<string, string>();
  const readable = text.replace(THREAD_PAGE, (href) => {
    const link = parseThreadLinkHref(href, [href]);
    if (link === null || link.environmentId === null) return href;
    const ref = { environmentId: link.environmentId, threadId: link.threadId };
    const hosted = hostedThreadLink(ref);
    if (hosted === href || !known(ref)) return href;
    written.set(hosted, href);
    return hosted;
  });
  return {
    text: readable,
    restore: (rewritten: string) => {
      let result = rewritten;
      for (const [hosted, href] of written) result = result.replaceAll(hosted, () => href);
      return result;
    },
  };
}
