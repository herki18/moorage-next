import { oneRepositorySpelling, repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import { isMoorageCheckoutOf } from "@t3tools/contracts/moorageProducts";

export { repositoryKey };

/** A typed repository as the settings show it: `github.com/Owner/name`. */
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

/** The same for a list, where the host most repositories share would push out what tells them apart. */
export function shortRepository(written: string): string {
  return repositoryLabel(written).replace(/^github\.com\//i, "");
}

/** Whether a folder T3 Code knows is a checkout of `key`, as `isMoorageCheckoutOf` decides. */
export function isCheckoutOf(
  key: string | null,
  folder: Parameters<typeof isMoorageCheckoutOf>[1],
): boolean {
  return isMoorageCheckoutOf(key, folder, oneRepositorySpelling);
}

/** Whether a pull request or issue on `host` in `repository` belongs to `key`. */
export function isInRepository(
  key: string | null,
  item: { readonly host?: string | undefined; readonly repository: string },
): boolean {
  if (key === null) return false;
  const path = item.repository.toLowerCase();
  return item.host === undefined
    ? key.slice(key.indexOf("/") + 1) === path
    : oneRepositorySpelling(`${item.host}/${path}`) === key;
}
