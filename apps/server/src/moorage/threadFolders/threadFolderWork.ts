import type { MoorageThreadFolderWork } from "@t3tools/contracts/moorageThreadFolders";
import type { WorktreeCleanupRules } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { StorageChecks } from "../../storageCleanup.ts";
import { lines, parseStatus, readGit } from "../storage/gitWork.ts";

const NAMES_LIMIT = 5;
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

/** The file in `StorageChecks.hiddenTrackedChange`'s sentence, or the sentence when it names none. */
const hiddenFile = (reason: string) => /\((.+)\)$/s.exec(reason)?.[1] ?? reason;

/** A path as compared with others: symlinks resolved, and case folded where Windows ignores it. */
export const folderKey = Effect.fn("ThreadFolderWork.folderKey")(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved = (yield* Path.Path).resolve(folder);
  const real = yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  return (yield* HostProcess.isWindows) ? real.toLowerCase() : real;
});

/**
 * What goes with a thread's worktree when it is deleted, null where it could not be told. Its
 * branches and stashes stay in the project's folder, so of its commits only those of a detached
 * HEAD go. A submodule keeps a repository of its own inside. `checks` are the ones the clean-up and
 * the Storage page decide with.
 */
export const readThreadFolderWork = Effect.fn("ThreadFolderWork.read")(function* (input: {
  readonly folder: string;
  readonly checks: Pick<
    StorageChecks,
    "branchChanged" | "hiddenTrackedChange" | "submoduleRemoval"
  >;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { folder, checks } = input;
  /** All of it: a list that was cut off says nothing about what it leaves out. */
  const read = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    readGit(cwd, args, { allowNonZeroExit }).pipe(
      Effect.filterOrFail(
        (result) => !result.stdoutTruncated,
        () => "cut off" as const,
      ),
      Effect.map((result) => result.stdout),
    );
  const looseCommits = orUnknown(
    read(folder, [
      "rev-list",
      "--count",
      "HEAD",
      "--not",
      "--branches",
      "--tags",
      "--remotes",
    ]).pipe(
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
  ]).pipe(Effect.map((stdout) => parseStatus(stdout).changed));

  const branch = orUnknown(
    read(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"], true).pipe(
      Effect.map((stdout) => stdout.trim() || null),
    ),
  );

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
    const hiddenChange = yield* checks.hiddenTrackedChange(folder, gitlinks);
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
    return { hiddenChange, submodules, inSubmodules: reason !== null };
  });

  const worktrees = orUnknown(
    Effect.gen(function* () {
      const listed = (yield* read(folder, ["worktree", "list", "--porcelain"])).split(/\r?\n\r?\n/);
      const own = yield* folderKey(folder);
      const others = yield* Effect.filter(listed, (entry) =>
        Effect.gen(function* () {
          const [, checkout] = /^worktree (.+)$/m.exec(entry) ?? [];
          if (checkout === undefined || /^(bare|prunable)\b/m.test(entry)) return false;
          return (yield* folderKey(checkout)).startsWith(own + path.sep);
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
      looseCommits,
      worktrees,
      branch,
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
  // Git was told to keep quiet about a hidden change, so only the check that found it names one.
  const changed =
    seen.changed === null || seen.hidden === null
      ? null
      : [
          ...seen.changed,
          ...(seen.hidden.hiddenChange === null ? [] : [hiddenFile(seen.hidden.hiddenChange)]),
        ];
  return {
    branch: seen.branch,
    changedFiles: (changed ?? []).slice(0, NAMES_LIMIT),
    changedFileCount: changed === null ? null : changed.length,
    // Of a folder Git cannot read, the check says "changed" for the wrong reason.
    halfDone: seen.changed === null ? null : seen.halfDone,
    looseCommits: seen.looseCommits,
    submoduleWork: seen.hidden === null ? null : seen.hidden.inSubmodules,
    worktrees: seen.worktrees,
    ignoredFiles: (ignored ?? []).slice(0, NAMES_LIMIT),
    ignoredFileCount: ignored === null ? null : ignored.length,
  } satisfies MoorageThreadFolderWork;
});
