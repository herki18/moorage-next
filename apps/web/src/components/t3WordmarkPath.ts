import { APP_ICON } from "../moorage/appIcon";

/** Moorage Next's mark in place of upstream's wordmark (TRADEMARK.md), and the box its ink sits in. */
export const T3_WORDMARK_VIEWBOX = { x: 2.5, y: 2.5, width: 19, height: 19 } as const;

export const T3_WORDMARK_PATH = APP_ICON.mark.paths.join("");
