import {
  type FreshFolderMakeAs,
  GitCommandError,
  type MoorageFreshFolder,
  type MoorageFreshFolderInspection,
  MoorageFreshFolderError,
  type MoorageFreshFoldersList,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import {
  freshFolderName,
  freshFoldersRoot,
  fullCopyMarkerPath,
  isFreshFolderCopy,
} from "./freshFolderPaths.ts";

const CHECKOUT_PROGRESS_LINE = /Updating files:\s+(\d+)%\s+\((\d+)\/(\d+)\)/;

/** Where a new thread's fresh folder goes, and how it is made. */
export interface FreshFolderPlan {
  readonly path: string;
  readonly makeAs: FreshFolderMakeAs;
}

export class FreshFolders extends Context.Service<
  FreshFolders,
  {
    /** Null when this computer starts the project's new threads the way T3 Code does. */
    readonly plan: (input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly message: string | undefined;
      readonly branch: string;
    }) => Effect.Effect<FreshFolderPlan | null>;
    /**
     * Makes `path` a clone of `sharedCopy` on a new `branch` at `startRef`, with `origin` pointing
     * where the shared copy's remote does, so the folder shares nothing with it afterwards.
     */
    readonly makeCopy: (input: {
      readonly sharedCopy: string;
      readonly path: string;
      readonly branch: string;
      readonly startRef: string;
      readonly baseRefName: string;
      readonly progress: GitVcsDriver.CreateWorktreeProgress;
    }) => Effect.Effect<{ readonly path: string; readonly refName: string }, GitCommandError>;
    /** Notes where a worktree made as a fresh folder started, for telling later if it merged. */
    readonly recordStart: (path: string, branch: string) => Effect.Effect<void>;
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<MoorageFreshFoldersList, MoorageFreshFolderError>;
    readonly inspect: (path: string) => Effect.Effect<MoorageFreshFolderInspection>;
    /** The next preparation of `threadId` starts its agent without running setup. */
    readonly startAnyway: (threadId: ThreadId) => Effect.Effect<void>;
    readonly takeStartAnyway: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/moorage/freshFolders/FreshFolders") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const startingAnyway = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
  const isCopy = (folder: string) =>
    isFreshFolderCopy(path, folder).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  const run = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({ operation: `FreshFolders.${operation}`, cwd, args, timeoutMs: null })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const tryRun = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    run(operation, cwd, args).pipe(
      Effect.map((stdout): string | null => stdout),
      Effect.orElseSucceed(() => null),
    );

  const root = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings;
    return freshFoldersRoot(settings, path, yield* HostProcess.HomeDirectory);
  });

  const plan: FreshFolders["Service"]["plan"] = Effect.fn("FreshFolders.plan")(
    function* (input) {
      const settings = yield* serverSettings.getSettings;
      const resolved = resolveProjectSettings(settings, input.projectId).settings;
      if (!resolved.freshFolderPerThread) return null;
      const folders = freshFoldersRoot(settings, path, yield* HostProcess.HomeDirectory);
      if (folders === null) {
        yield* Effect.logWarning(
          "The fresh folder location is not a folder here; using a worktree",
          {
            location: settings.freshFoldersDirectory,
          },
        );
        return null;
      }
      const base = path.join(
        folders,
        path.basename(path.resolve(input.projectRoot)),
        freshFolderName(input.message, input.branch),
      );
      let folder = base;
      for (let suffix = 2; yield* fileSystem.exists(folder); suffix++) folder = `${base}-${suffix}`;
      return { path: folder, makeAs: resolved.freshFolderMakeAs ?? "copy" };
    },
    Effect.orElseSucceed(() => null),
  );

  const recordStart: FreshFolders["Service"]["recordStart"] = (folder, branch) =>
    tryRun("recordStart.read", folder, ["rev-parse", "HEAD"]).pipe(
      Effect.flatMap((head) =>
        head === null
          ? Effect.void
          : git
              .writeConfigValue({ cwd: folder, key: `branch.${branch}.moorage-start`, value: head })
              .pipe(Effect.ignore),
      ),
    );

  const makeCopy: FreshFolders["Service"]["makeCopy"] = Effect.fn("FreshFolders.makeCopy")(
    function* (input) {
      const startCommit = yield* run("makeCopy.resolveStart", input.sharedCopy, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${input.startRef === "-" ? "@{-1}" : input.startRef}^{commit}`,
      ]);
      const remoteName = yield* git
        .resolvePrimaryRemoteName(input.sharedCopy)
        .pipe(Effect.orElseSucceed(() => null));
      const remoteUrl =
        remoteName === null
          ? null
          : yield* git
              .readConfigValue(input.sharedCopy, `remote.${remoteName}.url`)
              .pipe(Effect.orElseSucceed(() => null));
      const parent = path.dirname(input.path);
      yield* fileSystem.makeDirectory(parent, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "FreshFolders.makeCopy",
              command: "git clone",
              cwd: parent,
              detail: `Could not make the folder ${parent}.`,
              cause,
            }),
        ),
      );
      // Objects are hard-linked from the shared copy, so a copy takes a fraction of a second.
      yield* run("makeCopy.clone", parent, [
        "clone",
        "--local",
        "--no-checkout",
        "--quiet",
        "--origin",
        "moorage-shared",
        "--",
        input.sharedCopy,
        input.path,
      ]).pipe(
        Effect.onError(() =>
          fileSystem.remove(input.path, { recursive: true }).pipe(Effect.ignore),
        ),
      );
      yield* fileSystem
        .writeFileString(fullCopyMarkerPath(path, input.path), `${input.sharedCopy}\n`)
        .pipe(Effect.ignore);
      if (input.progress.onWorktreeClaimed)
        yield* Effect.uninterruptible(input.progress.onWorktreeClaimed(input.path));

      const clonedBranch = yield* tryRun("makeCopy.clonedBranch", input.path, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      yield* run("makeCopy.dropShared", input.path, ["remote", "remove", "moorage-shared"]);
      if (remoteName !== null && remoteUrl !== null) {
        yield* run("makeCopy.addOrigin", input.path, ["remote", "add", "origin", remoteUrl]);
        // The shared copy has just fetched, so its remote branches are the remote's, without a fetch.
        yield* run("makeCopy.copyRemoteBranches", input.path, [
          "fetch",
          "--quiet",
          "--no-tags",
          "--",
          input.sharedCopy,
          `+refs/remotes/${remoteName}/*:refs/remotes/origin/*`,
        ]);
        yield* run("makeCopy.dropRemoteHead", input.path, [
          "update-ref",
          "-d",
          "refs/remotes/origin/HEAD",
        ]).pipe(Effect.ignore);
        const remoteHead = yield* tryRun("makeCopy.remoteHead", input.sharedCopy, [
          "symbolic-ref",
          "--quiet",
          "--short",
          `refs/remotes/${remoteName}/HEAD`,
        ]);
        if (remoteHead !== null && remoteHead.startsWith(`${remoteName}/`)) {
          yield* tryRun("makeCopy.setRemoteHead", input.path, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            `refs/remotes/origin/${remoteHead.slice(remoteName.length + 1)}`,
          ]);
        }
      }
      const onCheckoutProgress = input.progress.onCheckoutProgress;
      yield* git.execute({
        operation: "FreshFolders.makeCopy.checkout",
        cwd: input.path,
        args: [
          "-c",
          "checkout.workers=0",
          "checkout",
          "--no-track",
          "-b",
          input.branch,
          startCommit,
        ],
        timeoutMs: null,
        appendTruncationMarker: true,
        keepLineCallbacksAfterTruncation: true,
        ...(onCheckoutProgress
          ? {
              env: { GIT_PROGRESS_DELAY: "0" },
              progress: {
                onStderrLine: (line: string) => {
                  const match = CHECKOUT_PROGRESS_LINE.exec(line);
                  return match
                    ? onCheckoutProgress({
                        percent: Math.max(0, Math.min(100, Number(match[1]))),
                        completed: Number(match[2]),
                        total: Number(match[3]),
                      })
                    : Effect.void;
                },
              },
            }
          : {}),
      });
      if (clonedBranch !== null && clonedBranch !== input.branch) {
        yield* tryRun("makeCopy.dropClonedBranch", input.path, ["branch", "-D", clonedBranch]);
      }
      const remotePrefix = remoteName === null ? null : `refs/remotes/${remoteName}/`;
      const baseBranch =
        remotePrefix !== null && input.baseRefName.startsWith(remotePrefix)
          ? input.baseRefName.slice(remotePrefix.length)
          : input.baseRefName.replace(/^refs\/heads\//, "");
      // The same keys `git worktree` gets, so pull requests and reviews find the base.
      yield* git
        .writeConfigValue({
          cwd: input.path,
          key: `branch.${input.branch}.t3-merge-base`,
          value: baseBranch,
        })
        .pipe(Effect.ignore);
      if (remotePrefix !== null && input.baseRefName.startsWith(remotePrefix)) {
        yield* git
          .writeConfigValue({
            cwd: input.path,
            key: `branch.${input.branch}.t3-merge-base-ref`,
            value: `refs/remotes/origin/${baseBranch}`,
          })
          .pipe(Effect.ignore);
      }
      yield* git
        .writeConfigValue({
          cwd: input.path,
          key: `branch.${input.branch}.moorage-start`,
          value: startCommit,
        })
        .pipe(Effect.ignore);
      yield* git.updateWorktreeSubmodules(input.path, { progress: input.progress });
      return { path: input.path, refName: input.branch };
    },
  );

  /** Commits on no remote branch, or null when Git cannot tell. */
  const unpushedCommits = (folder: string) =>
    tryRun("unpushedCommits", folder, ["rev-list", "--count", "HEAD", "--not", "--remotes"]).pipe(
      Effect.map((count) => {
        const parsed = count === null ? Number.NaN : Number(count);
        return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
      }),
    );

  const currentBranch = (folder: string) =>
    tryRun("currentBranch", folder, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

  const isMerged = Effect.fn("FreshFolders.isMerged")(function* (
    folder: string,
    branch: string | null,
  ) {
    if (branch === null) return false;
    const [start, baseRef, head] = yield* Effect.all([
      tryRun("isMerged.start", folder, ["config", "--get", `branch.${branch}.moorage-start`]),
      tryRun("isMerged.base", folder, ["config", "--get", `branch.${branch}.t3-merge-base-ref`]),
      tryRun("isMerged.head", folder, ["rev-parse", "HEAD"]),
    ]);
    if (start === null || baseRef === null || head === null || head === start) return false;
    const contained = yield* git
      .execute({
        operation: "FreshFolders.isMerged.contained",
        cwd: folder,
        args: ["merge-base", "--is-ancestor", head, baseRef],
        allowNonZeroExit: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    return contained?.exitCode === 0;
  });

  const list: FreshFolders["Service"]["list"] = Effect.fn("FreshFolders.list")(
    function* (projectId) {
      const project = Option.getOrNull(yield* projects.getShell(projectId));
      const folders = yield* root;
      if (project === null || folders === null) return { folders: [] };
      const directory = path.join(folders, path.basename(path.resolve(project.workspaceRoot)));
      const names = yield* fileSystem
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const [all, live] = yield* Effect.all([
        projections.getThreadWorktreePaths({ includeArchived: true }),
        projections.getThreadWorktreePaths(),
      ]);
      const realOf = (target: string) =>
        fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
      const bound = new Map<string, ThreadId>();
      for (const binding of all) {
        const real = yield* realOf(binding.worktreePath);
        if (!bound.has(real) || live.some((entry) => entry.threadId === binding.threadId))
          bound.set(real, binding.threadId);
      }
      const listed = yield* Effect.forEach(
        names.toSorted(),
        (name) =>
          Effect.gen(function* () {
            const folder = path.join(directory, name);
            if (!(yield* fileSystem.exists(path.join(folder, ".git")))) return null;
            const real = yield* realOf(folder);
            const threadId = bound.get(real) ?? null;
            const branch = yield* currentBranch(folder);
            const entry: MoorageFreshFolder = {
              path: folder,
              madeAs: (yield* isCopy(folder)) ? "copy" : "worktree",
              threadId,
              archived: threadId !== null && !live.some((binding) => binding.threadId === threadId),
              branch,
              unpushedCommits: yield* unpushedCommits(folder),
              merged: yield* isMerged(folder, branch),
            };
            return entry;
          }),
        { concurrency: 4 },
      );
      return { folders: listed.filter((entry) => entry !== null) };
    },
    Effect.mapError(
      (cause) =>
        new MoorageFreshFolderError({
          detail: `Could not list the thread folders: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );

  const inspect: FreshFolders["Service"]["inspect"] = Effect.fn("FreshFolders.inspect")(
    function* (folder) {
      const folders = yield* root.pipe(Effect.orElseSucceed(() => null));
      const resolved = path.resolve(folder);
      const copy = yield* isCopy(resolved);
      return {
        freshFolder: copy || (folders !== null && resolved.startsWith(`${folders}${path.sep}`)),
        branch: yield* currentBranch(resolved),
        // A worktree's branch stays in the shared copy when the folder goes.
        unpushedCommits: copy ? yield* unpushedCommits(resolved) : 0,
      };
    },
  );

  const startAnyway: FreshFolders["Service"]["startAnyway"] = (threadId) =>
    Ref.update(startingAnyway, (threads) => new Set([...threads, threadId]));

  const takeStartAnyway: FreshFolders["Service"]["takeStartAnyway"] = (threadId) =>
    Ref.modify(startingAnyway, (threads) => {
      if (!threads.has(threadId)) return [false, threads];
      const next = new Set(threads);
      next.delete(threadId);
      return [true, next];
    });

  return FreshFolders.of({
    plan,
    makeCopy,
    recordStart,
    list,
    inspect,
    startAnyway,
    takeStartAnyway,
  });
});

export const layer = Layer.effect(FreshFolders, make);
