import { isWindowsRenameLock } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";

/**
 * Renames what was written just now. Windows refuses that, for a folder too, while a virus scanner
 * or the search index still has one of the new files open, which ends by itself. It waits ten
 * seconds at most, less than a linked server waits for an answer.
 */
export const renameWhenFree = Effect.fn("moorage.renameWhenFree")(function* (
  from: string,
  to: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  yield* fs.rename(from, to).pipe(
    Effect.retry({
      times: 100,
      schedule: Schedule.spaced("100 millis"),
      while: (error) => platform === "win32" && isWindowsRenameLock(error),
    }),
  );
});
