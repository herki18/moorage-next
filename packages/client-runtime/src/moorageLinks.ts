import { DESKTOP_COMMAND_NAME } from "@t3tools/shared/productName";
import { buildNewThreadLink, promptLinkDeepLink } from "@t3tools/shared/promptLinks";

/**
 * A link that starts a thread with a prompt, for `app`, the address that serves Moorage Next. Without
 * one it opens the desktop app. T3 Code's own default is its hosted app, which is not ours.
 */
export function ownNewThreadLink(
  input: Omit<Parameters<typeof buildNewThreadLink>[0], "origin">,
  app: string | null,
): string {
  if (app !== null) return buildNewThreadLink({ ...input, origin: app });
  const link = new URL(buildNewThreadLink(input));
  return promptLinkDeepLink(link.pathname + link.search, DESKTOP_COMMAND_NAME);
}
