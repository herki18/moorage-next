import type { CheckoutFailure } from "@t3tools/contracts/moorageCheckout";
import { SourceControlRepositoryError } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { repositoryKey } from "./repository.ts";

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

/**
 * Why a clone failed once its second try over the other protocol failed too. An https refusal
 * says more than the SSH try after it, which fails for want of a key.
 */
export function fallbackReason(
  primary: CheckoutFailure | undefined,
  fallback: CheckoutFailure | undefined,
): CheckoutFailure | undefined {
  return primary === "no-access" ? primary : (fallback ?? primary);
}

/** Whether two remote URLs name one repository, however each is written. */
export function sameRepository(left: string, right: string): boolean {
  const key = repositoryKey(left);
  return key !== null && key === repositoryKey(right);
}

/**
 * A taken folder that already holds a checkout of the repository being cloned can be used as it
 * is: fails with `existing-checkout` then, and with the original error otherwise.
 */
export const asExistingCheckout = Effect.fn("checkout.asExistingCheckout")(function* <E>(
  services: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  },
  error: SourceControlRepositoryError,
  normalizeDestination: (destinationPath: string) => Effect.Effect<string, E>,
  input: { readonly destinationPath: string; readonly remoteUrl?: string | undefined },
) {
  const remoteUrl = input.remoteUrl?.trim();
  if (error.reason !== "destination-taken" || !remoteUrl) return yield* error;
  const destination = yield* normalizeDestination(input.destinationPath);
  // Without its own .git, git would answer for a repository the folder sits in.
  const isCheckout = yield* services.fileSystem
    .exists(services.path.join(destination, ".git"))
    .pipe(Effect.orElseSucceed(() => false));
  if (!isCheckout) return yield* error;
  const origin = yield* services.git
    .execute({
      operation: "checkout.existingCheckout",
      cwd: destination,
      args: ["remote", "get-url", "origin"],
    })
    .pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
  if (!sameRepository(origin, remoteUrl)) return yield* error;
  return yield* new SourceControlRepositoryError({
    operation: "cloneRepository",
    provider: error.provider,
    detail: "Destination path already holds a checkout of this repository.",
    reason: "existing-checkout",
  });
});
