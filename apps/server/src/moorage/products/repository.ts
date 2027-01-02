import { isMoorageCheckoutOf } from "@t3tools/contracts/moorageProducts";
import { type RepositoryIdentity, repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";

// The same steps as `repositoryKey` in client-runtime's moorageRepositories.ts, which the server
// can't import: the app checks with that one while you type, and this one decides.

/** A web or Git address for what a person typed: they may leave out `https://`. */
function remoteOf(written: string): string {
  const text = written.trim();
  const named = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[^/\s]+:(?!\d+\/)/.test(text);
  return named ? text : `https://${text}`;
}

/** `github.com/owner/name` for any way of writing a repository; null for text that names none. */
export function repositoryKey(written: string): string | null {
  const remote = remoteOf(written);
  if (parseGitRemoteRepository(remote) === null) return null;
  const key = builtInSourceControlDefinitions.repositoryKeyFromRemote(remote);
  return builtInSourceControlDefinitions.canonicalRepositoryKey(key.toLowerCase());
}

/**
 * The same key for a checkout, as `isCheckoutOf` on the web decides it: a fork's checkout belongs to
 * the fork, and not to the repository it was forked from.
 */
export const checkoutKey = (identity: RepositoryIdentity): string =>
  builtInSourceControlDefinitions.canonicalRepositoryKey(
    repositoryGroupingKeyOf(identity).toLowerCase(),
  );

/** How the settings show it: `github.com/Owner/name`, as `repositoryLabel` on the web does. */
export function repositoryLabel(written: string): string {
  // Without its scheme, an SSH address on a port of its own would be read as an https one.
  if (/^ssh:\/\/[^/]+:\d+\//i.test(written.trim())) return written.trim();
  return written
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
}

/** Whether a T3 Code project here is a checkout of `key`, as every app decides it. */
export function isCheckoutOf(
  key: string | null,
  folder: Parameters<typeof isMoorageCheckoutOf>[1],
): boolean {
  return isMoorageCheckoutOf(key, folder, (written) =>
    builtInSourceControlDefinitions.canonicalRepositoryKey(written.toLowerCase()),
  );
}

/** The address git clones for what a person typed. */
export const repositoryRemote = remoteOf;
