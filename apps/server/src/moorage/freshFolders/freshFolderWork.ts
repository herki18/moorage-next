import type { WorktreeCleanupRules } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { StorageChecks } from "../../storageCleanup.ts";
import { lines, parseStatus, readGit } from "../storage/gitWork.ts";
import { folderKey, fullCopySource } from "./freshFolderPaths.ts";

/** Beyond this many tags of its own a command line gets too long; then every tag counts. */
const OWN_TAGS_LIMIT = 200;
const IGNORED_NAMES_LIMIT = 5;
/** What installs and builds call their folders. Anything else that Git ignores is named. */
const MADE_AGAIN =
  /(^|\/)(node_modules|\.?venv|__pycache__|\.gradle|target|dist|build|out|bin|obj|coverage|\.cache|\.next|\.nuxt|\.output|\.turbo|\.vite|\.parcel-cache|\.svelte-kit|\.pytest_cache|\.mypy_cache|\.ruff_cache|DerivedData|Pods)\/$/;
/** Ignored files are named here, so the submodule check only looks for work. */
const RULES: WorktreeCleanupRules = {
  worktreeAfterDays: null,
  worktreeSettledAfterDays: null,
  worktreeOnMerge: false,
  worktreeOnDelete: false,
  worktreeUnchanged: false,
  worktreeKeepWhen: "uncommitted-changes",
};

const orUnknown = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map((value): A | null => value),
    Effect.orElseSucceed(() => null),
  );

/**
 * What goes with a folder when it is deleted, null where it could not be told. A full copy
 * (`copy`) takes its whole repository with it; a worktree's branches and stashes stay in the shared
 * copy, so there only a detached HEAD's commits go. Submodules keep a repository inside either.
 * `checks` are the ones the clean-up and the Storage page decide with.
 */
export const readFreshFolderWork = Effect.fn("FreshFolderWork.read")(function* (input: {
  readonly folder: string;
  readonly madeAs: "copy" | "worktree";
  readonly checks: Pick<
    StorageChecks,
    "branchChanged" | "hiddenTrackedChange" | "submoduleRemoval"
  >;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { folder, madeAs, checks } = input;
  /** All of it: a list that was cut off says nothing about what it leaves out. */
  const read = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    readGit(cwd, args, { allowNonZeroExit }).pipe(
      Effect.filterOrFail(
        (result) => !result.stdoutTruncated,
        () => "cut off" as const,
      ),
      Effect.map((result) => result.stdout),
    );
  const count = (args: ReadonlyArray<string>) =>
    orUnknown(
      read(folder, args).pipe(
        Effect.filterOrFail(
          (stdout) => /^\d+\s*$/.test(stdout),
          () => "no number" as const,
        ),
        Effect.map(Number),
      ),
    );

  const changes = read(folder, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]).pipe(Effect.map((stdout) => parseStatus(stdout).changed.length > 0));

  const ignoredIn = Effect.fnUntraced(function* (checkout: string) {
    const names = lines(
      yield* read(checkout, [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ]),
    );
    const inside = path.relative(folder, checkout).replaceAll(path.sep, "/");
    return names
      .filter((name) => !MADE_AGAIN.test(name))
      .map((name) => (inside === "" ? name : `${inside}/${name}`));
  });

  /** Files Git was told not to report, and submodules, which the first check finds on its way. */
  const hidden = Effect.gen(function* () {
    const gitlinks: Array<{ readonly repository: string; readonly file: string }> = [];
    const isHidden = (yield* checks.hiddenTrackedChange(folder, gitlinks)) !== null;
    const { reason } = yield* checks.submoduleRemoval(folder, RULES, gitlinks);
    const submodules =
      gitlinks.length === 0
        ? []
        : lines(
            yield* read(
              folder,
              [
                "submodule",
                "foreach",
                "--recursive",
                "--quiet",
                'printf "%s\\0" "$toplevel/$sm_path"',
              ],
              true,
            ),
          );
    return { isHidden, submodules, inSubmodules: reason !== null };
  });

  /** Tags the copy did not get from its shared copy, or every tag when that can't be compared. */
  const ownTags = Effect.gen(function* () {
    const list = ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags"];
    const here = lines(yield* read(folder, list), "\n");
    if (here.length === 0) return [];
    const source = yield* fullCopySource(path, folder);
    const shared = source === null ? null : yield* orUnknown(read(source, list));
    if (shared === null) return ["--tags"];
    const known = new Set(lines(shared, "\n"));
    const own = here.filter((tag) => !known.has(tag));
    return own.length > OWN_TAGS_LIMIT
      ? ["--tags"]
      : own.map((tag) => tag.slice(tag.indexOf(" ") + 1));
  });

  const commits =
    madeAs === "worktree"
      ? count(["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"])
      : orUnknown(ownTags).pipe(
          Effect.flatMap((tags) =>
            tags === null
              ? Effect.succeed(null)
              : count([
                  "rev-list",
                  "--count",
                  // Checkpoints only picture the folder; stashes and tags are looked at apart.
                  "--exclude=refs/t3/*",
                  "--exclude=refs/stash",
                  "--exclude=refs/tags/*",
                  // Holds every HEAD too, a detached one and those of other worktrees.
                  "--all",
                  ...tags,
                  "--not",
                  "--remotes",
                ]),
          ),
        );

  const stashes =
    madeAs === "worktree"
      ? Effect.succeed(0)
      : orUnknown(
          read(folder, ["stash", "list", "-z", "--format=%H"]).pipe(
            Effect.map((stdout) => lines(stdout).length),
          ),
        );

  const worktrees = orUnknown(
    Effect.gen(function* () {
      const listed = (yield* read(folder, ["worktree", "list", "--porcelain"])).split(/\r?\n\r?\n/);
      const own = yield* folderKey(path, folder);
      const others = yield* Effect.filter(listed, (entry) =>
        Effect.gen(function* () {
          const [, checkout] = /^worktree (.+)$/m.exec(entry) ?? [];
          if (checkout === undefined || /^(bare|prunable)\b/m.test(entry)) return false;
          const key = yield* folderKey(path, checkout);
          if (key === own) return false;
          return madeAs === "copy" || key.startsWith(own + path.sep);
        }),
      );
      return others.length;
    }),
  );

  const seen = yield* Effect.all(
    {
      changed: orUnknown(changes),
      hidden: orUnknown(hidden),
      halfDone: orUnknown(
        checks.branchChanged(folder, undefined).pipe(Effect.map((changed) => changed === true)),
      ),
      commits,
      stashes,
      worktrees,
    },
    { concurrency: 3 },
  );
  const ignored =
    seen.hidden === null
      ? null
      : yield* orUnknown(
          Effect.forEach([folder, ...seen.hidden.submodules], ignoredIn, { concurrency: 4 }).pipe(
            Effect.map((names) => names.flat()),
            // A repository in an ignored folder first, then files such as .env, then folders.
            Effect.flatMap((names) =>
              Effect.forEach(names, (name) =>
                (name.endsWith("/")
                  ? fileSystem.exists(path.join(folder, name, ".git"))
                  : Effect.succeed(false)
                ).pipe(
                  Effect.map((isRepository) => ({
                    name,
                    rank: isRepository ? 0 : name.endsWith("/") ? 2 : 1,
                  })),
                ),
              ),
            ),
            Effect.map((names) =>
              names.toSorted((left, right) => left.rank - right.rank).map(({ name }) => name),
            ),
          ),
        );
  return {
    localChanges:
      seen.changed === true || seen.hidden?.isHidden === true
        ? true
        : seen.changed === null || seen.hidden === null
          ? null
          : false,
    /** A rebase, merge or bisect that is not finished can hold changes nothing else shows. */
    halfDone: seen.halfDone,
    unpushedCommits: seen.commits,
    stashes: seen.stashes,
    submoduleWork: seen.hidden === null ? null : seen.hidden.inSubmodules,
    worktrees: seen.worktrees,
    ignoredFiles: (ignored ?? []).slice(0, IGNORED_NAMES_LIMIT),
    ignoredFileCount: ignored === null ? null : ignored.length,
  };
});
