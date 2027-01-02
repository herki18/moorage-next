import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { GITS_OWN } from "./measureWorker.ts";
import { PATHS_WITHOUT_OURS } from "../skills/worktreeStaging.ts";

/** So that Git doesn't write an index an agent may be about to write, nor ask for a password. */
const READ_ONLY = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
const REFLOG_READ = 2_000;
/** Where T3 Code keeps commits of worktrees it removed, which can be on no branch. */
const SAVED_HEADS = "--glob=refs/t3/removed-worktrees";
/** Commits and files up to which it is looked for the same change elsewhere. */
const COMPARED = 200;
/** In a folder with more than these nobody keeps clones. */
const NAMES_LOOKED_AT = 2_000;

export const lines = (text: string, separator = "\0") =>
  text.split(separator).filter((part) => part !== "");

const execute = Effect.fnUntraced(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly allowNonZeroExit?: boolean; readonly timeoutMs?: number } = {},
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  return yield* git.execute({
    operation: "storage.gitWork",
    cwd,
    args,
    env: READ_ONLY,
    maxOutputBytes: 64 * 1024 * 1024,
    appendTruncationMarker: true,
    timeoutMs: 120_000,
    ...options,
  });
});
export { execute as readGit };

/** The names in `git status -z`. That of a renamed file is followed by its old one. */
export function parseStatus(output: string) {
  const records = lines(output);
  const changed: string[] = [];
  const ignored: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    (record.startsWith("!! ") ? ignored : changed).push(record.slice(3));
    if (/^[RC]|^.[RC]/.test(record)) index += 1;
  }
  return { changed, ignored };
}

/** A folder of this computer is no other place: it can be removed next. */
const isOtherComputer = (address: string) =>
  !/^(?:[^/@]*@)?(?:localhost|127\.[\d.]+|\[::1\])[:/]/i.test(
    address.replace(/^[\w+]+:\/\//, ""),
  ) &&
  (/^(?:ssh|git|https?|git\+ssh|ssh\+git):\/\//i.test(address) ||
    // `host:path`, but not `C:\path` or `helper::address`.
    (!/^file:/i.test(address) && /^[^/\\:]{2,}:(?!:)/.test(address)));

/** Arguments for `--not` that stand for what was pushed to other computers. */
export const readPushed = Effect.fn("storage.readPushed")(function* (cwd: string) {
  const { stdout } = yield* execute(cwd, ["remote", "-v"]);
  const addresses = Map.groupBy(
    lines(stdout, "\n").map((line) => {
      const [name = "", rest = ""] = line.split("\t");
      return { name, address: rest.replace(/ \((?:fetch|push)\)(?: \[.*\])?$/, "") };
    }),
    ({ name }) => name,
  );
  const names = [...addresses].flatMap(([name, all]) =>
    all.every(({ address }) => isOtherComputer(address)) ? [name] : [],
  );
  return {
    names,
    not: names.length === 0 ? [] : ["--not", ...names.map((name) => `--remotes=${name}`)],
  };
});

/** For the list: how much work a checkout holds that is only here. */
export const countLocalWork = Effect.fn("storage.countLocalWork")(function* (input: {
  readonly cwd: string;
  readonly isClone: boolean;
  readonly builds: ReadonlyArray<string>;
  /** The same for all worktrees of a repository. */
  readonly pushed: ReadonlyArray<string> | null;
}) {
  const path = yield* Path.Path;
  const { cwd, isClone, pushed } = input;
  const readStatus = execute(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
    "--ignored=traditional",
    "--ignore-submodules=none",
    "--",
    ...PATHS_WITHOUT_OURS,
  ]).pipe(Effect.option);
  // Of a clone everything goes with it, of a worktree only what no branch has.
  const countAhead =
    pushed === null
      ? Effect.succeedNone
      : execute(cwd, [
          "rev-list",
          "--count",
          "HEAD",
          ...(isClone ? ["--branches", SAVED_HEADS] : []),
          ...pushed,
        ]).pipe(Effect.option);
  const [status, ahead] = yield* Effect.all([readStatus, countAhead], { concurrency: 2 });
  const files = Option.map(status, ({ stdout }) => parseStatus(stdout));
  const again = new Set(input.builds.map((folder) => `${folder.replaceAll(path.sep, "/")}/`));
  return {
    uncommitted: Option.isNone(files) ? null : files.value.changed.length,
    ignored: Option.isNone(files)
      ? null
      : files.value.ignored.filter((name) => !again.has(name) && !isPackages(name)).length,
    unpushed: Option.isNone(ahead) ? null : Number.parseInt(ahead.value.stdout, 10) || 0,
  };
});
export const isPackages = (name: string) => /(^|\/)node_modules\/$/.test(name);

interface Commit {
  readonly hash: string;
  readonly title: string;
}
const readCommits = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
  const { stdout } = yield* execute(cwd, ["log", "-z", "--format=%H %s", ...args]);
  return lines(stdout).map((line): Commit => {
    const end = line.indexOf(" ");
    return { hash: line.slice(0, end), title: line.slice(end + 1) };
  });
});

const PATCH_OPTIONS = [
  "-p",
  "--binary",
  "--full-index",
  "--no-merges",
  "--no-renames",
  "--no-color",
  "--no-notes",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
];
/** What each commit changes, without where in the files. Like `git patch-id`, but not without spaces. */
const readChanges = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
  const { stdout } = yield* execute(
    cwd,
    [
      "-c",
      "log.showSignature=false",
      "--literal-pathspecs",
      "log",
      "--format=%x00%H %at",
      ...PATCH_OPTIONS,
      ...args,
    ],
    { timeoutMs: 20_000 },
  );
  const changes: Array<{ readonly hash: string; readonly at: number; readonly change: string }> =
    [];
  for (const record of lines(stdout)) {
    const [head = "", ...patch] = record.split("\n");
    const [, hash, at] = /^([0-9a-f]{40,64}) (\d+)$/.exec(head) ?? [];
    if (hash === undefined) {
      // A file with such a character in it, so the change before isn't whole.
      changes.pop();
      continue;
    }
    const change = patch
      .filter((line) => line !== "" && !line.startsWith("index "))
      .map((line) => (line.startsWith("@@ ") ? "@@" : line))
      .join("\n");
    changes.push({ hash, at: Number(at), change });
  }
  // Other text than UTF-8 could look the same without being it.
  return changes.filter(({ change }) => change !== "" && !change.includes("\uFFFD"));
});

/**
 * Leaves out commits whose change another commit made as well, as after a rebase or new words for
 * a commit. In doubt a commit stays in the list.
 */
const withoutEqual = Effect.fn("storage.withoutEqual")(function* (
  cwd: string,
  commits: ReadonlyArray<Commit>,
  /** Arguments that stand for the commits that stay. */
  kept: ReadonlyArray<string>,
) {
  if (commits.length === 0 || commits.length > COMPARED || kept.length === 0) return commits;
  const hashes = commits.map(({ hash }) => hash);
  return yield* Effect.gen(function* () {
    const own = yield* readChanges(cwd, ["--no-walk", ...hashes]);
    if (own.length === 0) return commits;
    const { stdout } = yield* execute(cwd, [
      "log",
      "-z",
      "--no-walk",
      "--name-only",
      "--no-renames",
      "--format=",
      ...hashes,
    ]);
    const names = new Set(lines(stdout.replaceAll("\n", "\0")));
    const since = DateTime.formatIso(
      DateTime.makeUnsafe(Math.min(...own.map(({ at }) => at)) * 1000),
    );
    const others = yield* readChanges(cwd, [
      `--since=${since}`,
      "--full-diff",
      ...kept,
      "--",
      ...(names.size > COMPARED ? [] : names),
    ]);
    const known = new Set(others.map(({ change }) => change));
    const equal = new Set(own.filter(({ change }) => known.has(change)).map(({ hash }) => hash));
    return commits.filter(({ hash }) => !equal.has(hash));
  }).pipe(Effect.orElseSucceed(() => commits));
});

/**
 * Commits that only this worktree remembers: Git keeps the way its HEAD went, for example before
 * a commit was amended, in the worktree itself. Null when that is too long to follow.
 */
export const readForgotten = Effect.fn("storage.readForgotten")(function* (cwd: string) {
  const log = yield* execute(cwd, ["reflog", "show", "--format=%H", "HEAD"], {
    allowNonZeroExit: true,
  });
  const own = yield* execute(cwd, [
    "for-each-ref",
    "--format=%(objectname)",
    "refs/worktree",
    "refs/bisect",
    "refs/rewritten",
  ]);
  const tips = [...new Set([...lines(log.stdout, "\n"), ...lines(own.stdout, "\n")])];
  if (tips.length === 0) return [];
  if (tips.length > REFLOG_READ) return null;
  const kept = ["--branches", "--tags", "--remotes"];
  const commits = yield* readCommits(cwd, [
    "--ignore-missing",
    ...tips,
    "--not",
    ...kept,
    "--glob=refs/stash",
  ]);
  return yield* withoutEqual(cwd, commits, kept);
});

/** Commits of a clone that no other computer has: those in use, and those only its log remembers. */
export const readClonesOwn = Effect.fn("storage.readClonesOwn")(function* (
  cwd: string,
  pushed: Effect.Success<ReturnType<typeof readPushed>>,
) {
  const born = yield* execute(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], {
    allowNonZeroExit: true,
  });
  const refs = [
    ...(born.exitCode === 0 ? ["HEAD"] : []),
    SAVED_HEADS,
    // Checkpoints hold what a folder looked like, and stashes are told apart.
    "--exclude=refs/t3/*",
    "--exclude=refs/stash",
    "--all",
  ];
  const kept = pushed.names.map((name) => `--remotes=${name}`);
  const inUse = yield* readCommits(cwd, [...refs, ...pushed.not]);
  const all = yield* readCommits(cwd, [...refs, "--reflog", "--not", "--glob=refs/stash", ...kept]);
  const used = new Set(inUse.map(({ hash }) => hash));
  return {
    inUse: yield* withoutEqual(cwd, inUse, kept),
    older: yield* withoutEqual(
      cwd,
      all.filter(({ hash }) => !used.has(hash)),
      kept,
    ),
  };
});

/** Tags that the server a clone came from doesn't have, or that couldn't be compared with it. */
export const readOwnTags = Effect.fn("storage.readOwnTags")(function* (
  cwd: string,
  remotes: ReadonlyArray<string>,
) {
  const { stdout } = yield* execute(cwd, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    "refs/tags",
  ]);
  const own = lines(stdout, "\n");
  if (own.length === 0) return [];
  const there = yield* Effect.forEach(remotes, (remote) =>
    execute(cwd, ["ls-remote", "--tags", "--", remote], { timeoutMs: 15_000 }).pipe(
      Effect.map((listed) => lines(listed.stdout, "\n").map((line) => line.replace("\t", " "))),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ),
  );
  const pushed = new Set(there.flat());
  return own
    .filter((tag) => !pushed.has(tag))
    .map((tag) => tag.slice(tag.indexOf(" ") + 1 + "refs/tags/".length));
});

/** What somebody put into `.git` of a clone: hooks, own ignore rules and anything unknown. */
export const readGitFiles = Effect.fn("storage.readGitFiles")(function* (dotGit: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const namesIn = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const hooks = (yield* namesIn(path.join(dotGit, "hooks"))).filter(
    (name) => !name.endsWith(".sample"),
  );
  const info = yield* Effect.filter(["exclude", "attributes", "grafts"], (name) =>
    fileSystem.readFileString(path.join(dotGit, "info", name)).pipe(
      Effect.map((text) => text.split("\n").some((line) => /^\s*[^#\s]/.test(line))),
      Effect.orElseSucceed(() => false),
    ),
  );
  const others = (yield* namesIn(dotGit)).filter((name) => !GITS_OWN.test(name));
  return [
    ...hooks.map((name) => `.git/hooks/${name}`),
    ...info.map((name) => `.git/info/${name}`),
    ...others.map((name) => `.git/${name}`),
  ].toSorted();
});

/** Repositories known to take part of their contents from this one, which would break them. */
export const findBorrowers = Effect.fn("storage.findBorrowers")(function* (
  target: string,
  clones: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const namesIn = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(
      Effect.map((names) =>
        names.length > NAMES_LOOKED_AT ? [] : names.map((name) => path.join(folder, name)),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  const parents = [target, ...clones].map((clone) => path.dirname(clone));
  // Beside its own folder too, as where every organization has a folder.
  const cousins = yield* namesIn(path.dirname(path.dirname(target)));
  const beside = yield* Effect.forEach(new Set([...parents, ...cousins]), namesIn, {
    concurrency: 16,
  });
  return yield* Effect.filter(
    new Set([...clones, ...cousins, ...beside.flat()]),
    (clone) =>
      Effect.gen(function* () {
        if (clone === target) return false;
        for (const objects of [path.join(clone, ".git", "objects"), path.join(clone, "objects")]) {
          const text = yield* fileSystem
            .readFileString(path.join(objects, "info", "alternates"))
            .pipe(Effect.orElseSucceed(() => ""));
          for (const line of lines(text, "\n")) {
            const lender = path.resolve(objects, line);
            const real = yield* fileSystem
              .realPath(lender)
              .pipe(Effect.orElseSucceed(() => lender));
            if (real.startsWith(target + path.sep)) return true;
          }
        }
        return false;
      }),
    { concurrency: 16 },
  );
});

/** How a clone is set up by somebody who knows that others take part of their contents from it. */
export const readMayLend = Effect.fn("storage.readMayLend")(function* (cwd: string) {
  const { stdout } = yield* execute(
    cwd,
    ["config", "--get-regexp", "^(extensions\\.preciousobjects|gc\\.pruneexpire)$"],
    { allowNonZeroExit: true },
  );
  return /preciousobjects (?:true|1|yes|on)$|pruneexpire never$/im.test(stdout);
});
