import { preloadChunk } from "~/lib/chunkReloadGuard";

/** Where this browser kept Products before the server did. Read once, then removed. */
export const BROWSER_COPY_KEY = "moorage:products:v7";

/**
 * Hands the Products an early version left in this browser to the server. Few browsers have any, and
 * what does it brings the made-up items along to leave those out, so it loads only where there are.
 */
export function takeOverBrowserProducts() {
  if (globalThis.localStorage?.getItem(BROWSER_COPY_KEY))
    preloadChunk(async () => (await import("./browserCopy")).copyBrowserProducts());
}
