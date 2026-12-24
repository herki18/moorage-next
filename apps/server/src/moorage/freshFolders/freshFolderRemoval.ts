import type { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isFullCopyOf } from "./freshFolderPaths.ts";
import { holdsNoWork, readFreshFolderWork } from "./freshFolderWork.ts";

/** Why a full copy stays when removal is not forced: its work exists nowhere else. */
const keepReason = Effect.fn("FreshFolderRemoval.keepReason")(function* (
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  folder: string,
) {
  const work = yield* readFreshFolderWork({ execute, folder, madeAs: "copy" });
  if (work.localChanges === true) return "contains modified or untracked files";
  if ((work.unpushedCommits ?? 0) > 0) return "has commits that are not pushed";
  if ((work.stashes ?? 0) > 0) return "has stashed changes";
  if ((work.worktrees ?? 0) > 0) return "holds the repository of other worktrees";
  if (!holdsNoWork(work) || work.ignoredFileCount === null) return "could not be checked";
  return work.ignoredFileCount > 0 ? `has ignored files (${work.ignoredFiles.join(", ")})` : null;
});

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
  const kept = input.force ? null : yield* keepReason(input.execute, folder);
  if (kept !== null) return yield* refuse(`'${folder}' ${kept}, use --force to delete it`);
  const failure = yield* removeFolder(folder).pipe(
    Effect.mapError((cause) => refuse(`failed to delete '${folder}'`, cause)),
  );
  if (failure !== undefined) return yield* refuse(`failed to delete '${folder}'`, failure);
  // Callers read Git's result; nothing is left for Git to unregister.
  return Option.some(yield* input.run(["version"], path.dirname(folder)));
});
