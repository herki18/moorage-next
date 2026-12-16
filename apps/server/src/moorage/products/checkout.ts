import type { CheckoutFailure } from "@t3tools/contracts";
import { cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";

// Git prints these in English: clones run with LANGUAGE=C. Order matters, since a failed write can
// also say the folder exists, and an unreachable SSH host also says to check access rights.
const FAILURES: ReadonlyArray<readonly [CheckoutFailure, RegExp]> = [
  ["no-space", /no space left on device|disk quota exceeded|ENOSPC|not enough space/i],
  [
    "destination-taken",
    /already exists and is not an empty directory|destination path already exists/i,
  ],
  [
    "unreachable",
    /could not resolve host|could not resolve hostname|name or service not known|temporary failure in name resolution|connection timed out|operation timed out|connection refused|network is unreachable|no route to host|failed to connect|couldn't connect to server|the clone timed out/i,
  ],
  [
    "no-access",
    /repository not found|authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|access denied|access rights|returned error: 40[134]|\b40[134]\b.*(?:forbidden|not found|unauthorized)|host key verification failed/i,
  ],
];

/** Why `git clone` failed, from what it printed; undefined when none of the plain reasons fit. */
export function cloneFailureOf(detail: string): CheckoutFailure | undefined {
  return FAILURES.find(([, pattern]) => pattern.test(detail))?.[0];
}

/** Whether two remote URLs name one repository, however each is written. */
export function sameRepository(left: string, right: string): boolean {
  const leftPath = cloneUrlRepositoryPath(left.trim())?.toLowerCase();
  return leftPath !== undefined && leftPath === cloneUrlRepositoryPath(right.trim())?.toLowerCase();
}
