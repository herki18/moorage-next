// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous digest of short text.
import * as NodeCrypto from "node:crypto";

import type {
  StorageAnswer,
  StorageRefusal,
  StorageRemovePart,
} from "@t3tools/contracts/moorageStorage";
import type { WorktreeCleanupRules } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { type FoundFolder, readGitPlace, registeredWorktrees } from "./findFolders.ts";
import {
  findBorrowers,
  isPackages,
  lines,
  parseStatus,
  readClonesOwn,
  readForgotten,
  readGit,
  readGitFiles,
  readMayLend,
  readOwnTags,
  readPushed,
} from "./gitWork.ts";
import { type Agreed, confirmBuilds, type FoundBuild, inspect } from "./lookThrough.ts";
import { programsUsing } from "./openFiles.ts";
import { isHeldBy, type Removal } from "./removalNotes.ts";

const NAMES_SHOWN = 12;
/** Every file counts here: the owner is told, and decides. */
const RULES: WorktreeCleanupRules = {
  worktreeAfterDays: null,
  worktreeSettledAfterDays: null,
  worktreeOnMerge: false,
  worktreeOnDelete: false,
  worktreeUnchanged: false,
  worktreeKeepWhen: "uncommitted-changes",
};

export interface Look {
  readonly answer: StorageAnswer;
  /** Git asks for this where submodules or changes are in the way that were looked at here. */
  readonly needsForce: boolean;
  /** Null where nothing can go. */
  readonly agreed: Agreed | null;
}

/**
 * What speaks against removing something, and what would be lost with it, at this moment. The
 * clean-up's own checks decide about checkouts. Not knowing is a reason to refuse.
 */
export const lookAt = Effect.fn("storage.lookAt")(function* (input: {
  readonly found: FoundFolder;
  readonly part: StorageRemovePart;
  readonly isThreadBusy: boolean;
  /** Other clones, which can take their contents from this one. */
  readonly clones: ReadonlyArray<string>;
  /** The removal this is for, which locks the worktree itself. */
  readonly removal?: Removal;
}) {
  const { found, part } = input;
  const target = found.path;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const { checks } = yield* StorageCleanup.StorageCleanup;

  const refusals: StorageRefusal[] = [];
  const refuse = (reason: StorageRefusal["reason"], more: Omit<StorageRefusal, "reason"> = {}) => {
    refusals.push({ reason, ...more });
  };
  const run = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    readGit(target, args, { allowNonZeroExit });
  const count = (args: ReadonlyArray<string>) =>
    run(["rev-list", "--count", ...args]).pipe(
      Effect.map(({ stdout }) => Number.parseInt(stdout, 10)),
    );

  let uncommitted: ReadonlyArray<string> = [];
  let ignored: ReadonlyArray<string> = [];
  let agreed: Agreed | null = null;
  let keptCommits = 0;
  let needsForce = false;
  let files = 0;
  let commits: ReadonlyArray<string> = [];
  let tags: ReadonlyArray<string> = [];
  let gitFiles: ReadonlyArray<string> = [];
  let mayLend = false;
  /** The commit, the branches and every file: whatever differs later is no longer what was asked. */
  const seen: string[] = [];
  const finish = (): Look => {
    const builds = agreed?.builds ?? [];
    const loses = {
      uncommitted: uncommitted.slice(0, NAMES_SHOWN),
      uncommittedCount: uncommitted.length,
      ignored: ignored.slice(0, NAMES_SHOWN),
      ignoredCount: ignored.length,
      commits: commits.slice(0, NAMES_SHOWN),
      commitsCount: commits.length,
      tags: tags.slice(0, NAMES_SHOWN),
      tagsCount: tags.length,
      gitFiles: gitFiles.slice(0, NAMES_SHOWN),
      builds: builds.map(({ folder, bytes }) => ({ folder, bytes })),
      files,
    };
    const proof = NodeCrypto.createHash("sha256")
      .update(
        JSON.stringify([
          target,
          part,
          identity,
          seen,
          uncommitted.toSorted(),
          ignored.toSorted(),
          builds.map(({ folder }) => folder),
          [commits, tags, gitFiles],
        ]),
      )
      .digest("hex");
    return {
      answer: {
        refusals,
        loses,
        keptCommits,
        mayLend,
        hasOpenThread: found.threads.some(({ state }) => state === "open"),
        proof,
      },
      needsForce,
      agreed,
    };
  };

  let identity = "";
  /** A folder itself, reached without a link in its place. */
  const readIdentity = Effect.fnUntraced(
    function* (folder: string) {
      const info = yield* fileSystem.lstat(folder);
      if (info.type !== "Directory" || (yield* fileSystem.realPath(folder)) !== folder) return null;
      return `${info.dev}:${Option.getOrNull(info.ino)}`;
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("gone")),
  );
  const own = yield* readIdentity(target);
  if (own === "gone" || own === null) {
    refuse(own === null ? "link" : "gone");
    return finish();
  }
  identity = own;

  const refusePrograms = Effect.fnUntraced(function* (folders: ReadonlyArray<string>) {
    const looksAtVariables = found.kind === "temporary";
    const programs = yield* programsUsing(folders, { looksAtVariables });
    if (programs === null) return refuse("unclear");
    const names = [...new Set([...programs.values()].flatMap((one) => [...one]))].toSorted();
    if (names.length > 0) refuse("program", { count: names.length, names: names.slice(0, 5) });
  });

  /** The gate. Whoever removes passes it once more, with what is agreed to here. */
  const lookThrough = Effect.fnUntraced(function* (
    own: ReadonlyArray<string>,
    admin: string | null = null,
  ) {
    const first = yield* inspect(target, own, admin);
    // Of test repositories in the code nothing would be lost.
    const isAllNamed = first.repositories.length === first.repositoryCount;
    const fixtures =
      found.kind === "temporary" || !isAllNamed
        ? []
        : yield* Effect.filter(first.repositories, (name) =>
            fileSystem.readDirectory(path.join(target, name)).pipe(
              Effect.flatMap((names) =>
                checks.isTrackedBareFixture(path.join(target, name), names),
              ),
              Effect.orElseSucceed(() => false),
            ),
          );
    const known = [...own, ...fixtures];
    const inside = {
      ...first,
      repositories: first.repositories.filter((name) => !fixtures.includes(name)),
      repositoryCount: first.repositoryCount - fixtures.length,
    };
    const named = found.kind === "temporary" ? [] : yield* confirmBuilds(target, inside.builds);
    agreed = { known, seen: inside, builds: named };
    if (part === "builds") return { inside, named };
    seen.push(inside.digest);
    // One that Git has files of is no build, whoever made it.
    for (const one of inside.builds) if (!named.includes(one)) seen.push(one.digest);
    if (inside.repositoryCount > 0)
      refuse("repository-inside", {
        count: inside.repositoryCount,
        names: inside.repositories.slice(0, NAMES_SHOWN),
      });
    if (inside.readOnly.length > 0)
      refuse("read-only", { names: inside.readOnly.slice(0, NAMES_SHOWN) });
    if (!inside.isWhole) refuse("unclear");
    return { inside, named };
  });

  if (found.kind === "temporary") {
    if (part === "builds") refuse("nothing");
    if (input.isThreadBusy) refuse("agent");
    yield* refusePrograms([target]);
    files = (yield* lookThrough([])).inside.files;
    return finish();
  }
  if (found.kind !== "clone" && found.kind !== "worktree") {
    refuse("not-known");
    return finish();
  }
  const place = yield* readGitPlace(target);
  if (place?.kind !== found.kind) {
    refuse("not-known");
    return finish();
  }

  const occupant = yield* checks.occupant(target);
  if (part === "builds") {
    // A terminal that is only open there is no reason: a build in it has files open.
    if (occupant === "agent" || input.isThreadBusy) refuse("agent");
    const { inside, named } = yield* lookThrough([""]);
    if (named.length === 0) refuse(inside.builds.length === 0 ? "nothing" : "not-ignored");
    else yield* refusePrograms(named.map(({ folder }) => path.join(target, folder)));
    const namesOf = (isIt: (build: FoundBuild) => string | null) =>
      named.flatMap((one) => isIt(one) ?? []);
    const repositories = [
      ...new Set([
        ...namesOf(({ repository }) => repository),
        ...inside.repositories.filter((name) =>
          named.some(({ folder }) => name.startsWith(folder + path.sep)),
        ),
      ]),
    ];
    if (repositories.length > 0)
      refuse("repository-inside", { count: repositories.length, names: repositories });
    const readOnly = namesOf(({ folder, stays }) => (stays === "read-only" ? folder : null));
    if (readOnly.length > 0) refuse("read-only", { names: readOnly });
    if (named.some(({ stays }) => stays === "unclear")) refuse("unclear");
    return finish();
  }

  if (occupant !== null) refuse(occupant);
  else if (input.isThreadBusy) refuse("agent");
  yield* refusePrograms([target]);
  if (yield* checks.containsProjectRoot([target], yield* projectStore.listShells()))
    refuse("project");
  if ((yield* taskFolders.find(target)) !== null) refuse("several-repositories");

  const changed = yield* checks.branchChanged(target, undefined);
  if (changed === "detached" || changed === "unborn") refuse("commits");
  else if (changed) refuse("half-done");
  seen.push((yield* run(["rev-parse", "HEAD"], true)).stdout);
  const pushed = yield* readPushed(target);

  if (place.kind === "worktree") {
    const isOwn = input.removal !== undefined && isHeldBy(place.admin, input.removal.id);
    if (!isOwn && (yield* fileSystem.exists(path.join(place.admin, "locked")))) refuse("locked");
    if (changed === false) keptCommits = yield* count(["HEAD", ...pushed.not]);
    const forgotten = yield* readForgotten(target);
    if (forgotten === null) refuse("unclear");
    else commits = forgotten.map(({ title }) => title);
  } else {
    const registered = yield* registeredWorktrees(place.common);
    const borrowers = yield* findBorrowers(target, input.clones);
    const others = registered.length + borrowers.length;
    if (others > 0) refuse("worktrees", { count: others });
    mayLend = yield* readMayLend(target);
    tags = yield* readOwnTags(target, pushed.names);
    gitFiles = yield* readGitFiles(place.common);
    seen.push((yield* run(["for-each-ref", "--format=%(objectname) %(refname)"])).stdout);
    const stashes = yield* run(["stash", "list", "-z", "--format=%H"], true);
    const stashCount = lines(stashes.stdout).length;
    if (stashCount > 0) refuse("stash", { count: stashCount });
    // As the clean-up looks at submodules, whose whole history goes as well.
    const { inUse, older } = yield* readClonesOwn(target, pushed);
    commits = older.map(({ title }) => title);
    seen.push(...older.map(({ hash }) => hash));
    // A stash is made of commits as well.
    const isSaid = refusals.some(({ reason }) => reason === "commits" || reason === "stash");
    if (inUse.length > 0 && !isSaid) refuse("commits", { count: inUse.length });
  }

  const status = yield* run([
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (status.stdoutTruncated) refuse("unclear");
  uncommitted = parseStatus(status.stdout).changed;
  const gitlinks: Array<{ readonly repository: string; readonly file: string }> = [];
  const hidden = yield* checks.hiddenTrackedChange(target, gitlinks);
  if (hidden !== null) refuse("unclear", { names: [hidden] });
  const namesIgnored = Effect.fnUntraced(function* (checkout: string) {
    const names = yield* readGit(checkout, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]);
    if (names.stdoutTruncated) refuse("unclear");
    return lines(names.stdout);
  });
  const others = yield* namesIgnored(target);
  /** This checkout and its submodules, all looked at here. */
  const known = [""];
  const submodules = yield* checks.submoduleRemoval(target, RULES, gitlinks);
  if (submodules.reason !== null) refuse("submodule");
  if (gitlinks.length > 0) {
    // Their own repositories go as well, so what they pushed has to be on another computer too.
    const populated = yield* run(
      ["submodule", "foreach", "--recursive", "--quiet", 'printf "%s\\0" "$toplevel/$sm_path"'],
      true,
    );
    for (const submodule of lines(populated.stdout)) {
      const own = yield* readGit(submodule, ["rev-parse", "--absolute-git-dir"]);
      const dotGit = own.stdout.replace(/\n$/, "");
      const name = path.relative(target, submodule);
      known.push(name, path.relative(target, dotGit));
      const inside = [...(yield* namesIgnored(submodule)), ...(yield* readGitFiles(dotGit))];
      others.push(...inside.map((one) => `${name.replaceAll(path.sep, "/")}/${one}`));
      const { names } = yield* readPushed(submodule);
      if (names.length === 0 && !refusals.some(({ reason }) => reason === "submodule"))
        refuse("submodule");
    }
  }
  needsForce = submodules.force || uncommitted.length > 0;

  const { named } = yield* lookThrough(known, place.kind === "worktree" ? place.admin : null);
  const again = new Set(named.map(({ folder }) => `${folder.replaceAll(path.sep, "/")}/`));
  ignored = others
    .filter((name) => !again.has(name))
    .toSorted((left, right) => Number(isPackages(left)) - Number(isPackages(right)));
  return finish();
});
