import {
  type FreshFolderMakeAs,
  GitCommandError,
  isLiveSubagentShell,
  type MoorageFreshFolder,
  type MoorageFreshFolderInspection,
  MoorageFreshFolderError,
  type MoorageFreshFolderUser,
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

import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { availableBranchName } from "../../vcs/GitVcsDriverCore.ts";
import {
  folderKey,
  freshFolderName,
  freshFoldersRoot,
  fullCopyMarkerPath,
  isFreshFolderCopy,
  isFullCopyOf,
} from "./freshFolderPaths.ts";

const CHECKOUT_PROGRESS_LINE = /Updating files:\s+(\d+)%\s+\((\d+)\/(\d+)\)/;

/** Where a new thread's fresh folder goes, and how it is made. */
export interface FreshFolderPlan {
  readonly path: string;
  readonly makeAs: FreshFolderMakeAs;
  /** The `-N` that kept the folder apart from another with the same words; its branch gets it too. */
  readonly suffix: number | null;
}

export class FreshFolders extends Context.Service<
  FreshFolders,
  {
    /**
     * Null when this computer starts the project's new threads the way T3 Code does. The planned
     * folder is made empty here, so no other launch can plan the same one; `release` gives it up.
     */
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
    /**
     * Renames a fresh folder's branch to `newBranch` with the folder's suffix, so fresh folders
     * keep apart without reading each other, and apart from the shared copy's and its remotes'.
     */
    readonly renameBranch: (input: {
      readonly sharedCopy: string;
      readonly folder: string;
      readonly suffix: number | null;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitCommandError>;
    /** Removes a planned folder nothing was made in. */
    readonly release: (path: string) => Effect.Effect<void>;
    /** How `path` was made as a fresh folder, or null when it is none. */
    readonly madeAs: (path: string) => Effect.Effect<FreshFolderMakeAs | null>;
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

  // Git's default timeout, unless a copy needs longer: only a clone or copied refs pass null.
  const run = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    timeoutMs?: number | null,
  ) =>
    git
      .execute({
        operation: `FreshFolders.${operation}`,
        cwd,
        args,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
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

  const reserve = (folder: string) =>
    fileSystem.makeDirectory(folder).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
    );

  const isEmptyFolder = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(
      Effect.map((names) => names.length === 0),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(true)),
      Effect.orElseSucceed(() => false),
    );

  const release: FreshFolders["Service"]["release"] = (folder) =>
    isEmptyFolder(folder).pipe(
      Effect.flatMap((empty) =>
        // Node removes no folder without `recursive`, empty or not.
        empty ? fileSystem.remove(folder, { recursive: true }) : Effect.void,
      ),
      Effect.ignore,
    );

  const plan: FreshFolders["Service"]["plan"] = Effect.fn("FreshFolders.plan")(
    function* (input) {
      const settings = yield* serverSettings.getSettings;
      const resolved = resolveProjectSettings(settings, input.projectId).settings;
      if (!resolved.freshFolderPerThread) return null;
      // A project that tracks other repositories gets a task folder; the apps read the same rule.
      const project = Option.getOrNull(yield* projects.getShell(input.projectId));
      if ((project?.trackedFolders?.length ?? 0) > 0) return null;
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
      yield* fileSystem.makeDirectory(path.dirname(base), { recursive: true });
      // Making the folder is the reservation: a second launch with the same words gets `-2`.
      let suffix: number | null = null;
      while (!(yield* reserve(suffix === null ? base : `${base}-${suffix}`)))
        suffix = (suffix ?? 1) + 1;
      return {
        path: suffix === null ? base : `${base}-${suffix}`,
        makeAs: resolved.freshFolderMakeAs ?? "copy",
        suffix,
      };
    },
    // Failures only: a cancelled launch must not go on as a worktree.
    Effect.catch((cause) =>
      Effect.logWarning("Could not plan a fresh folder; using a worktree", { cause }).pipe(
        Effect.as(null),
      ),
    ),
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
      // Only a folder this copy fills is removed when the clone fails; `plan` reserved it empty.
      if (!(yield* isEmptyFolder(input.path))) {
        return yield* new GitCommandError({
          operation: "FreshFolders.makeCopy",
          command: "git clone",
          cwd: parent,
          detail: `The folder ${input.path} is already in use.`,
        });
      }
      // Until the launch knows the path, only this removes a failed or interrupted copy.
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Objects are hard-linked from the shared copy, so a copy takes a fraction of a second.
          yield* restore(
            run(
              "makeCopy.clone",
              parent,
              [
                "clone",
                "--local",
                "--no-checkout",
                "--quiet",
                "--origin",
                "moorage-shared",
                "--",
                input.sharedCopy,
                input.path,
              ],
              null,
            ),
          );
          // Unmarked, the copy would pass for a worktree and hide its unpushed commits.
          yield* fileSystem
            .writeFileString(fullCopyMarkerPath(path, input.path), `${input.sharedCopy}\n`)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    operation: "FreshFolders.makeCopy",
                    command: "git clone",
                    cwd: input.path,
                    detail: `Could not mark ${input.path} as a fresh folder.`,
                    cause,
                  }),
              ),
            );
          if (input.progress.onWorktreeClaimed) yield* input.progress.onWorktreeClaimed(input.path);
        }).pipe(
          Effect.onError(() =>
            fileSystem.remove(input.path, { recursive: true }).pipe(Effect.ignore),
          ),
        ),
      );

      const clonedBranch = yield* tryRun("makeCopy.clonedBranch", input.path, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      yield* run("makeCopy.dropShared", input.path, ["remote", "remove", "moorage-shared"]);
      // The base can sit on another remote, such as upstream/main; the copy gets that one too.
      const remoteNames = ((yield* tryRun("makeCopy.remotes", input.sharedCopy, ["remote"])) ?? "")
        .split(/\r?\n/)
        .filter((name) => name !== "");
      const baseRemote =
        remoteNames
          .filter((name) => input.baseRefName.startsWith(`refs/remotes/${name}/`))
          .toSorted((left, right) => right.length - left.length)[0] ?? null;
      const copiedRemotes = new Map<string, string>();
      if (remoteName !== null) copiedRemotes.set(remoteName, "origin");
      if (baseRemote !== null && baseRemote !== remoteName && baseRemote !== "origin")
        copiedRemotes.set(baseRemote, baseRemote);
      for (const [sharedName, copyName] of copiedRemotes) {
        const url =
          sharedName === remoteName
            ? remoteUrl
            : yield* git
                .readConfigValue(input.sharedCopy, `remote.${sharedName}.url`)
                .pipe(Effect.orElseSucceed(() => null));
        if (url === null) {
          copiedRemotes.delete(sharedName);
          continue;
        }
        yield* run("makeCopy.addRemote", input.path, ["remote", "add", "--", copyName, url]);
        // The shared copy has just fetched, so its remote branches are the remote's, without a fetch.
        yield* run(
          "makeCopy.copyRemoteBranches",
          input.path,
          [
            "fetch",
            "--quiet",
            "--no-tags",
            "--",
            input.sharedCopy,
            `+refs/remotes/${sharedName}/*:refs/remotes/${copyName}/*`,
          ],
          null,
        );
        yield* run("makeCopy.dropRemoteHead", input.path, [
          "update-ref",
          "-d",
          `refs/remotes/${copyName}/HEAD`,
        ]).pipe(Effect.ignore);
        const remoteHead = yield* tryRun("makeCopy.remoteHead", input.sharedCopy, [
          "symbolic-ref",
          "--quiet",
          "--short",
          `refs/remotes/${sharedName}/HEAD`,
        ]);
        if (remoteHead !== null && remoteHead.startsWith(`${sharedName}/`)) {
          yield* tryRun("makeCopy.setRemoteHead", input.path, [
            "symbolic-ref",
            `refs/remotes/${copyName}/HEAD`,
            `refs/remotes/${copyName}/${remoteHead.slice(sharedName.length + 1)}`,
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
          // The clone's own branch may share the new branch's name, such as main.
          "-B",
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
        yield* tryRun("makeCopy.dropClonedBranch", input.path, [
          "branch",
          "-D",
          "--",
          clonedBranch,
        ]);
      }
      const baseBranch =
        baseRemote !== null
          ? input.baseRefName.slice(`refs/remotes/${baseRemote}/`.length)
          : input.baseRefName.replace(/^refs\/(heads|remotes)\//, "");
      // The same keys `git worktree` gets, so pull requests and reviews find the base.
      yield* git
        .writeConfigValue({
          cwd: input.path,
          key: `branch.${input.branch}.t3-merge-base`,
          value: baseBranch,
        })
        .pipe(Effect.ignore);
      const baseCopyRemote = baseRemote === null ? undefined : copiedRemotes.get(baseRemote);
      if (baseCopyRemote !== undefined) {
        yield* git
          .writeConfigValue({
            cwd: input.path,
            key: `branch.${input.branch}.t3-merge-base-ref`,
            value: `refs/remotes/${baseCopyRemote}/${baseBranch}`,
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

  /** The shared copy's branches and its remotes' without the remote name, or null on failure. */
  const branchesOfSharedCopy = (sharedCopy: string) =>
    Effect.all(
      [
        run("branchNames.remotes", sharedCopy, ["remote"]),
        git.execute({
          operation: "FreshFolders.branchNames",
          cwd: sharedCopy,
          args: ["for-each-ref", "--format=%(refname)", "refs/heads/", "refs/remotes/"],
          timeoutMs: 10_000,
          // Exceeding the limit fails the read, so no name is picked from a partial list.
          maxOutputBytes: 16 * 1024 * 1024,
        }),
      ],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([remoteOutput, refs]) => {
        // A remote's name can hold a slash, such as corp/origin.
        const remotes = remoteOutput
          .split(/\r?\n/)
          .filter((name) => name !== "")
          .toSorted((left, right) => right.length - left.length);
        return refs.stdout.split(/\r?\n/).flatMap((ref) => {
          if (ref.startsWith("refs/heads/")) return [ref.slice("refs/heads/".length)];
          const remote = remotes.find((name) => ref.startsWith(`refs/remotes/${name}/`));
          if (remote === undefined) return [];
          const name = ref.slice(`refs/remotes/${remote}/`.length);
          return name === "HEAD" ? [] : [name];
        });
      }),
      Effect.orElseSucceed(() => null),
    );

  const renameBranch: FreshFolders["Service"]["renameBranch"] = Effect.fn(
    "FreshFolders.renameBranch",
  )(function* (input) {
    const wanted = input.suffix === null ? input.newBranch : `${input.newBranch}-${input.suffix}`;
    if (input.oldBranch === wanted) return { branch: wanted };
    const taken = yield* branchesOfSharedCopy(input.sharedCopy);
    // Without the shared copy's names, Git's own rename still keeps clear of the folder's.
    return yield* git.renameBranch({
      cwd: input.folder,
      oldBranch: input.oldBranch,
      newBranch: taken === null ? wanted : availableBranchName(taken, wanted),
    });
  });

  /**
   * Commits on no remote branch, or null when Git cannot tell. A full copy holds every branch it
   * has, and a detached HEAD; a worktree's other branches live on in the shared copy.
   */
  const unpushedCommits = (folder: string, madeAs: FreshFolderMakeAs | "detached-worktree") =>
    tryRun("unpushedCommits", folder, [
      "rev-list",
      "--count",
      ...(madeAs === "copy" ? ["--branches", "HEAD"] : ["HEAD"]),
      "--not",
      // A detached worktree's commits on a branch stay in the shared copy; the rest go with it.
      ...(madeAs === "detached-worktree" ? ["--branches"] : []),
      "--remotes",
    ]).pipe(
      Effect.map((count) => {
        const parsed = count === null || count === "" ? Number.NaN : Number(count);
        return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
      }),
    );

  /** Whether files are changed or added and not committed, or null when Git cannot tell. */
  const localChanges = (folder: string) =>
    tryRun("localChanges", folder, [
      "status",
      "--porcelain",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]).pipe(Effect.map((status) => (status === null ? null : status !== "")));

  const currentBranch = (folder: string) =>
    tryRun("currentBranch", folder, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

  const keyOf = (folder: string) =>
    folderKey(path, folder).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  const commonDirKey = (folder: string) =>
    tryRun("commonDir", folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
      Effect.flatMap((commonDir) => (commonDir === null ? Effect.succeed(null) : keyOf(commonDir))),
    );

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
        args: ["merge-base", "--is-ancestor", "--end-of-options", head, baseRef],
        allowNonZeroExit: true,
      })
      .pipe(Effect.orElseSucceed(() => null));
    return contained?.exitCode === 0;
  });

  const madeAs: FreshFolders["Service"]["madeAs"] = Effect.fn("FreshFolders.madeAs")(
    function* (folder) {
      if (yield* isCopy(folder)) return "copy";
      const folders = yield* root.pipe(Effect.orElseSucceed(() => null));
      if (folders === null) return null;
      const [key, rootKey] = [yield* keyOf(folder), yield* keyOf(folders)];
      return key !== rootKey && isWithinRoot(path, key, rootKey) ? "worktree" : null;
    },
  );

  /** The threads whose folder this is, archived ones included. */
  const usersOf = Effect.fn("FreshFolders.usersOf")(function* (folder: string) {
    const key = yield* keyOf(folder);
    const bindings = yield* projections
      .getThreadWorktreePaths({ includeArchived: true })
      .pipe(Effect.orElseSucceed(() => []));
    const users: Array<MoorageFreshFolderUser> = [];
    for (const binding of bindings) {
      if ((yield* keyOf(binding.worktreePath)) !== key) continue;
      const shell = yield* projections
        .getThreadShell(binding.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) continue;
      users.push({
        threadId: binding.threadId,
        title: shell.title,
        archived: shell.archivedAt !== null,
        working: isLiveSubagentShell(shell) || (shell.runningSubagentCount ?? 0) > 0,
      });
    }
    return users;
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
      const bound = new Map<string, ThreadId>();
      for (const binding of all) {
        const key = yield* keyOf(binding.worktreePath);
        if (!bound.has(key) || live.some((entry) => entry.threadId === binding.threadId))
          bound.set(key, binding.threadId);
      }
      // Another project whose folder has the same name shares this directory.
      const projectCommonDir = yield* commonDirKey(project.workspaceRoot);
      const ofThisProject = Effect.fn("FreshFolders.list.ofThisProject")(function* (
        folder: string,
        copy: boolean,
      ) {
        if (copy)
          return yield* isFullCopyOf(path, folder, project.workspaceRoot).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
        return projectCommonDir !== null && (yield* commonDirKey(folder)) === projectCommonDir;
      });
      const listed = yield* Effect.forEach(
        names.toSorted(),
        (name) =>
          Effect.gen(function* () {
            const folder = path.join(directory, name);
            if (!(yield* fileSystem.exists(path.join(folder, ".git")))) return null;
            const copy = yield* isCopy(folder);
            if (!(yield* ofThisProject(folder, copy))) return null;
            const threadId = bound.get(yield* keyOf(folder)) ?? null;
            const branch = yield* currentBranch(folder);
            const entry: MoorageFreshFolder = {
              path: folder,
              madeAs: copy ? "copy" : "worktree",
              threadId,
              archived: threadId !== null && !live.some((binding) => binding.threadId === threadId),
              branch,
              unpushedCommits: yield* unpushedCommits(folder, copy ? "copy" : "worktree"),
              localChanges: yield* localChanges(folder),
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
        new MoorageFreshFolderError({ detail: "Could not list the thread folders.", cause }),
    ),
  );

  const inspect: FreshFolders["Service"]["inspect"] = Effect.fn("FreshFolders.inspect")(
    function* (folder) {
      const resolved = path.resolve(folder);
      const made = yield* madeAs(resolved);
      // Git runs only in fresh folders, so this cannot probe any other repository.
      if (made === null)
        return {
          freshFolder: false,
          madeAs: null,
          branch: null,
          unpushedCommits: null,
          localChanges: null,
          threads: [],
        };
      const branch = yield* currentBranch(resolved);
      return {
        freshFolder: true,
        madeAs: made,
        branch,
        // A worktree's branch stays in the shared copy when the folder goes.
        unpushedCommits:
          made === "copy"
            ? yield* unpushedCommits(resolved, "copy")
            : branch === null
              ? yield* unpushedCommits(resolved, "detached-worktree")
              : 0,
        localChanges: yield* localChanges(resolved),
        threads: yield* usersOf(resolved),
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
    renameBranch,
    release,
    madeAs,
    makeCopy,
    recordStart,
    list,
    inspect,
    startAnyway,
    takeStartAnyway,
  });
});

export const layer = Layer.effect(FreshFolders, make);
