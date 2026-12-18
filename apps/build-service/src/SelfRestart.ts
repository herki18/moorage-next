import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import type * as BuildQueue from "./BuildQueue.ts";

export const DEFAULT_EXECUTABLE_UPDATE_CHECK_INTERVAL = Duration.seconds(60);

const LINUX_DELETED_SUFFIX = " (deleted)";

export interface ExecutableReplacementDetectorOptions {
  readonly selfExePath?: string | undefined;
  readonly executablePath?: string | undefined;
}

const fileIdentity = (info: FileSystem.File.Info): string | undefined => {
  if (Option.isNone(info.ino)) return undefined;
  const birth = Option.isSome(info.birthtime) ? `:${info.birthtime.value.getTime()}` : "";
  return `${info.dev}:${info.ino.value}${birth}`;
};

/**
 * Captures the running executable's path and file identity at startup and returns an effect
 * reporting whether a replacement regular file has been swapped into its place.
 */
export const makeExecutableReplacementDetector = Effect.fn(
  "buildService.makeExecutableReplacementDetector",
)(function* (options: ExecutableReplacementDetectorOptions = {}) {
  const fs = yield* FileSystem.FileSystem;
  const selfExePath = options.selfExePath ?? "/proc/self/exe";
  const fallbackExecPath = options.executablePath ?? process.execPath;

  const initialLink = yield* fs.readLink(selfExePath).pipe(Effect.option);
  const initialPath =
    Option.isSome(initialLink) && !initialLink.value.endsWith(LINUX_DELETED_SUFFIX)
      ? initialLink.value
      : fallbackExecPath;

  const initialStat = yield* fs.stat(initialPath).pipe(Effect.option);
  const initialIdentity =
    Option.isSome(initialStat) && initialStat.value.type === "File"
      ? fileIdentity(initialStat.value)
      : undefined;

  return Effect.gen(function* () {
    // Require a replacement regular file on disk so deleting the binary does not crash-loop Restart=always.
    const currentStat = yield* fs.stat(initialPath).pipe(Effect.option);
    if (Option.isNone(currentStat) || currentStat.value.type !== "File") {
      return false;
    }

    const currentLink = yield* fs.readLink(selfExePath).pipe(Effect.option);
    if (Option.isSome(currentLink) && currentLink.value.endsWith(LINUX_DELETED_SUFFIX)) {
      return true;
    }

    if (initialIdentity === undefined) {
      return false;
    }
    const currentIdentity = fileIdentity(currentStat.value);
    return currentIdentity !== undefined && currentIdentity !== initialIdentity;
  });
});

/**
 * Waits until the build queue is idle and the running executable has been replaced, then closes
 * the queue under its lock so no new work starts before the service exits for systemd to restart it.
 */
export const awaitExecutableUpdateRestart = Effect.fn("buildService.awaitExecutableUpdateRestart")(
  function* (options: {
    readonly queue: BuildQueue.BuildQueue["Service"];
    readonly isExecutableReplaced: Effect.Effect<boolean>;
    readonly checkInterval?: Duration.Duration | undefined;
  }): Effect.fn.Return<void> {
    const checkInterval = options.checkInterval ?? DEFAULT_EXECUTABLE_UPDATE_CHECK_INTERVAL;
    const wake = yield* Queue.dropping<void>(1);
    const unsubscribe = options.queue.subscribeIdle(() => {
      Queue.offerUnsafe(wake, undefined);
    });

    yield* Effect.gen(function* () {
      while (true) {
        yield* Queue.take(wake).pipe(Effect.timeoutOption(checkInterval));
        const shouldExit = yield* options.queue.tryCloseIfIdle(options.isExecutableReplaced);
        if (shouldExit) {
          return;
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(unsubscribe)));
  },
);
