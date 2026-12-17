import type { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isFullCopyOf } from "./freshFolderPaths.ts";

const STATUS_CHECK_MAX_BYTES = 64 * 1024;
const CHECK_TIMEOUT_MS = 60_000;

/** Why a full copy stays when removal is not forced: its work exists nowhere else. */
const keepReason = Effect.fn("FreshFolderRemoval.keepReason")(
  function* (
    input: {
      readonly operation: string;
      readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
    },
    folder: string,
  ) {
    const status = yield* input.execute({
      operation: input.operation,
      cwd: folder,
      args: ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
      maxOutputBytes: STATUS_CHECK_MAX_BYTES,
      appendTruncationMarker: true,
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    if (status.stdout !== "" || status.stdoutTruncated)
      return "contains modified or untracked files";
    const unpushed = yield* input.execute({
      operation: input.operation,
      cwd: folder,
      // HEAD counts commits made on a detached HEAD; an unborn one fails, so it is not checked.
      args: ["rev-list", "--count", "--branches", "HEAD", "--not", "--remotes"],
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    return unpushed.stdout.trim() === "0" ? null : "has commits that are not pushed";
  },
  Effect.orElseSucceed(() => "could not be checked"),
);

/**
 * Moorage Next: a fresh folder made as a full copy of `cwd` is a clone of its own, so it goes
 * whole. None for any other folder, which Git's own removal handles.
 */
export const removeFullCopy = Effect.fn("FreshFolderRemoval.removeFullCopy")(function* <
  A,
  E,
  R,
  RemoveError,
  RemoveRequirements,
>(
  input: {
    readonly operation: string;
    readonly cwd: string;
    readonly force: boolean;
    readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
    readonly run: (args: ReadonlyArray<string>, cwd: string) => Effect.Effect<A, E, R>;
  },
  folder: string,
  removeFolder: (
    folder: string,
  ) => Effect.Effect<string | undefined, RemoveError, RemoveRequirements>,
  refuse: (message: string, cause?: unknown) => GitCommandError,
) {
  const path = yield* Path.Path;
  if (!(yield* isFullCopyOf(path, folder, input.cwd))) return Option.none<A>();
  const kept = input.force ? null : yield* keepReason(input, folder);
  if (kept !== null) return yield* refuse(`'${folder}' ${kept}, use --force to delete it`);
  const failure = yield* removeFolder(folder).pipe(
    Effect.mapError((cause) => refuse(`failed to delete '${folder}'`, cause)),
  );
  if (failure !== undefined) return yield* refuse(`failed to delete '${folder}'`, failure);
  // Callers read Git's result; nothing is left for Git to unregister.
  return Option.some(yield* input.run(["version"], path.dirname(folder)));
});
