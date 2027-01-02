import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageThreadFolderWork } from "@t3tools/contracts/moorageThreadFolders";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import { managedWorktreesDirectories } from "../../worktreesDirectory.ts";
import { folderKey, readThreadFolderWork } from "./threadFolderWork.ts";

/** What a thread's worktree needs that T3 Code does not do itself. */
export class ThreadFolders extends Context.Service<
  ThreadFolders,
  {
    /**
     * The remote branch as this computer last fetched it, for a launch that cannot reach the
     * remote. Null when it never did.
     */
    readonly lastFetched: (
      cwd: string,
      remote: { readonly remoteName: string; readonly branchName: string },
    ) => Effect.Effect<{ readonly commitSha: string; readonly remoteRefName: string } | null>;
    /** What deleting the folder would lose. Null for one T3 Code does not keep worktrees in. */
    readonly inspect: (
      path: string,
      checks: Parameters<typeof readThreadFolderWork>[0]["checks"],
    ) => Effect.Effect<MoorageThreadFolderWork | null>;
    /** The next preparation of `threadId` starts its agent without running setup. */
    readonly startAnyway: (threadId: ThreadId) => Effect.Effect<void>;
    readonly takeStartAnyway: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/moorage/threadFolders/ThreadFolders") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const startingAnyway = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());

  const lastFetched: ThreadFolders["Service"]["lastFetched"] = Effect.fn(
    "ThreadFolders.lastFetched",
  )(function* (cwd, remote) {
    const remoteRefName = `${remote.remoteName}/${remote.branchName}`;
    const commitSha = yield* git
      .execute({
        operation: "ThreadFolders.lastFetched",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRefName}^{commit}`],
      })
      .pipe(
        Effect.map((result) => result.stdout.trim()),
        Effect.orElseSucceed(() => ""),
      );
    return commitSha === "" ? null : { commitSha, remoteRefName };
  });

  const isKeptHere = Effect.fn("ThreadFolders.isKeptHere")(function* (folder: string) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return false;
    const key = yield* folderKey(folder);
    const directories = managedWorktreesDirectories(
      settings,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
    for (const directory of directories) {
      const root = yield* folderKey(directory);
      if (key !== root && isWithinRoot(path, key, root)) return true;
    }
    return false;
  });

  const inspect: ThreadFolders["Service"]["inspect"] = Effect.fn("ThreadFolders.inspect")(
    function* (folder, checks) {
      const resolved = path.resolve(folder);
      // Git runs only in folders kept for threads, so this cannot probe any other repository.
      if (!(yield* isKeptHere(resolved))) return null;
      return yield* readThreadFolderWork({ folder: resolved, checks });
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(GitVcsDriver.GitVcsDriver, git),
  );

  const startAnyway: ThreadFolders["Service"]["startAnyway"] = (threadId) =>
    Ref.update(startingAnyway, (threads) => new Set([...threads, threadId]));

  const takeStartAnyway: ThreadFolders["Service"]["takeStartAnyway"] = (threadId) =>
    Ref.modify(startingAnyway, (threads) => {
      if (!threads.has(threadId)) return [false, threads];
      const next = new Set(threads);
      next.delete(threadId);
      return [true, next];
    });

  return ThreadFolders.of({ lastFetched, inspect, startAnyway, takeStartAnyway });
});

export const layer = Layer.effect(ThreadFolders, make);
