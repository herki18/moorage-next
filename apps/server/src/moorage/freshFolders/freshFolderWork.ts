import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { folderKey, fullCopySource } from "./freshFolderPaths.ts";

const CHECK_TIMEOUT_MS = 60_000;
const LIST_MAX_BYTES = 1024 * 1024;
/** Beyond this many tags of its own a command line gets too long; then every tag counts. */
const OWN_TAGS_LIMIT = 200;
const IGNORED_NAMES_LIMIT = 5;
const IGNORED_FOLDERS_LOOKED_AT = 200;
/** An index an agent is about to write stays free. */
const READ_ONLY = { GIT_OPTIONAL_LOCKS: "0" };

type Execute = GitVcsDriver.GitVcsDriver["Service"]["execute"];

/** What goes with a folder when it is deleted. Null where Git could not tell. */
export interface FreshFolderWork {
  readonly localChanges: boolean | null;
  readonly unpushedCommits: number | null;
  readonly stashes: number | null;
  /** Other checkouts that are in the folder, or whose repository is. */
  readonly worktrees: number | null;
  readonly ignoredFiles: ReadonlyArray<string>;
  readonly ignoredFileCount: number | null;
}

const linesOf = (text: string) => text.split(/\r?\n/).filter((line) => line !== "");

const orUnknown = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map((value): A | null => value),
    Effect.orElseSucceed(() => null),
  );

const add = (left: number | null, right: number | null) =>
  left === null || right === null ? null : left + right;

/** Whether the folder can go without losing anything, ignored files aside. */
export const holdsNoWork = (work: Omit<FreshFolderWork, "ignoredFiles" | "ignoredFileCount">) =>
  work.localChanges === false &&
  work.unpushedCommits === 0 &&
  work.stashes === 0 &&
  work.worktrees === 0;

/**
 * Reads what only `folder` holds. A full copy (`copy`) takes its whole repository with it; a
 * worktree's branches and stashes stay in the shared copy, so there only a detached HEAD's
 * commits go. Submodules keep a repository inside either kind.
 */
export const readFreshFolderWork = Effect.fn("FreshFolderWork.read")(function* (input: {
  readonly execute: Execute;
  readonly folder: string;
  readonly madeAs: "copy" | "worktree";
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { folder, madeAs } = input;
  const run = (args: ReadonlyArray<string>, cwd = folder) =>
    input
      .execute({
        operation: "FreshFolderWork.read",
        cwd,
        args,
        env: READ_ONLY,
        maxOutputBytes: LIST_MAX_BYTES,
        timeoutMs: CHECK_TIMEOUT_MS,
      })
      .pipe(Effect.map((result) => result.stdout));
  const count = (args: ReadonlyArray<string>, cwd = folder) =>
    run(args, cwd).pipe(
      Effect.map((stdout) => {
        const parsed = Number(stdout.trim());
        return stdout.trim() !== "" && Number.isInteger(parsed) ? parsed : null;
      }),
      Effect.orElseSucceed(() => null),
    );
  const isRepository = (candidate: string) => fileSystem.exists(path.join(candidate, ".git"));

  /** Changes come before ignored files, so a list cut short still says whether there are any. */
  const files = input
    .execute({
      operation: "FreshFolderWork.files",
      cwd: folder,
      args: [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=normal",
        "--ignored=matching",
        "--ignore-submodules=none",
      ],
      env: READ_ONLY,
      maxOutputBytes: LIST_MAX_BYTES,
      appendTruncationMarker: true,
      stopAtOutputLimit: true,
      timeoutMs: CHECK_TIMEOUT_MS,
    })
    .pipe(
      Effect.flatMap(({ stdout }) =>
        Effect.gen(function* () {
          const records = stdout.split("\0").filter((record) => record !== "");
          const ignored = records.flatMap((record) =>
            record.startsWith("!! ") ? [record.slice(3)] : [],
          );
          // Whole ignored folders are installs and builds, unless one is a repository.
          const repositories = yield* Effect.filter(
            ignored.filter((name) => name.endsWith("/")).slice(0, IGNORED_FOLDERS_LOOKED_AT),
            (name) => isRepository(path.join(folder, name)),
            { concurrency: 16 },
          );
          const names = [...repositories, ...ignored.filter((name) => !name.endsWith("/"))];
          return {
            localChanges: records.length > 0 && !records[0]!.startsWith("!! "),
            ignoredFiles: names.slice(0, IGNORED_NAMES_LIMIT),
            ignoredFileCount: names.length,
          };
        }),
      ),
      orUnknown,
      Effect.map(
        (read) => read ?? { localChanges: null, ignoredFiles: [], ignoredFileCount: null },
      ),
    );

  /** Tags the copy did not get from its shared copy, or every tag when that can't be compared. */
  const ownTags = Effect.gen(function* () {
    const list = ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags"];
    const here = linesOf(yield* run(list));
    if (here.length === 0) return [];
    const source = yield* fullCopySource(path, folder);
    const shared = source === null ? null : yield* orUnknown(run(list, source));
    if (shared === null) return ["--tags"];
    const known = new Set(linesOf(shared));
    const own = here.filter((tag) => !known.has(tag));
    return own.length > OWN_TAGS_LIMIT
      ? ["--tags"]
      : own.map((tag) => tag.slice(tag.indexOf(" ") + 1));
  });

  const ownCommits =
    madeAs === "copy"
      ? ownTags.pipe(
          Effect.flatMap((tags) =>
            count([
              "rev-list",
              "--count",
              // Checkpoints only picture the folder; stashes and tags are looked at on their own.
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
          Effect.orElseSucceed(() => null),
        )
      : count(["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"]);

  const countStashes = (args: ReadonlyArray<string>) =>
    orUnknown(
      run([...args, "stash", "list", "--format=%H"]).pipe(
        Effect.map((stdout) => linesOf(stdout).length),
      ),
    );

  const worktrees = orUnknown(
    Effect.gen(function* () {
      const listed = (yield* run(["worktree", "list", "--porcelain"])).split(/\r?\n\r?\n/);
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

  /** The submodules' own repositories, also of those the checked out branch no longer has. */
  const submodules = Effect.gen(function* () {
    const gitDir = (yield* run(["rev-parse", "--absolute-git-dir"])).trim();
    const found: string[] = [];
    const waiting = [path.join(gitDir, "modules")];
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      const names: ReadonlyArray<string> = yield* fileSystem
        .readDirectory(next)
        .pipe(
          Effect.catchReason("PlatformError", "NotFound", () =>
            Effect.succeed<ReadonlyArray<string>>([]),
          ),
        );
      if (names.includes("HEAD") && names.includes("objects")) {
        found.push(next);
        waiting.push(path.join(next, "modules"));
        continue;
      }
      // A submodule's name can hold slashes.
      for (const name of names) {
        const inside = path.join(next, name);
        if ((yield* fileSystem.stat(inside)).type === "Directory") waiting.push(inside);
      }
    }
    return found;
  });

  const inSubmodules = submodules.pipe(
    Effect.flatMap((repositories) =>
      Effect.forEach(
        repositories,
        (repository) => {
          // Its checkout may be gone, and Git refuses to start where that one should be.
          const at = [`--git-dir=${repository}`, `--work-tree=${repository}`];
          return Effect.all({
            commits: count([
              ...at,
              "rev-list",
              "--count",
              "--exclude=refs/stash",
              "--exclude=refs/tags/*",
              "--all",
              "--not",
              "--remotes",
            ]),
            stashes: countStashes(at),
          });
        },
        { concurrency: 4 },
      ),
    ),
    Effect.map((all) => ({
      commits: all.reduce<number | null>((sum, { commits }) => add(sum, commits), 0),
      stashes: all.reduce<number | null>((sum, { stashes }) => add(sum, stashes), 0),
    })),
    Effect.orElseSucceed(() => ({ commits: null, stashes: null })),
  );

  const read = yield* Effect.all(
    {
      files,
      ownCommits,
      ownStashes: madeAs === "copy" ? countStashes([]) : Effect.succeed(0),
      worktrees,
      inSubmodules,
    },
    { concurrency: 3 },
  );
  return {
    ...read.files,
    unpushedCommits: add(read.ownCommits, read.inSubmodules.commits),
    stashes: add(read.ownStashes, read.inSubmodules.stashes),
    worktrees: read.worktrees,
  } satisfies FreshFolderWork;
});
