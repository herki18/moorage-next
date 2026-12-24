import type { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { isFullCopyOf } from "./freshFolderPaths.ts";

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
    readonly cwd: string;
    readonly force: boolean;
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
  // Its repository goes too, which only somebody who was asked can agree to.
  if (!input.force)
    return yield* refuse(
      `'${folder}' is a full copy with its own repository, use --force to delete it`,
    );
  const failure = yield* removeFolder(folder).pipe(
    Effect.mapError((cause) => refuse(`failed to delete '${folder}'`, cause)),
  );
  if (failure !== undefined) return yield* refuse(`failed to delete '${folder}'`, failure);
  // Callers read Git's result; nothing is left for Git to unregister.
  return Option.some(yield* input.run(["version"], path.dirname(folder)));
});
