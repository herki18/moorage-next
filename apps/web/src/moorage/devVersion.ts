import { APP_BASE_NAME } from "../branding";

/**
 * `vp run dev --share --built` builds for production but sets the release channel to "dev"; the
 * same test in apps/web/vite/devVersion.ts gives it its own icon.
 */
export const IS_DEV_VERSION = import.meta.env.DEV || import.meta.env.VITE_RELEASE_CHANNEL === "dev";

/** The dev version's name, which ends a tab's title so it is never taken for the installed one. */
export const DEV_VERSION_NAME = IS_DEV_VERSION ? `${APP_BASE_NAME} Dev` : null;
