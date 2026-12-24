import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const MOORAGE_STORAGE_WS_METHODS = {
  moorageStoragePage: "moorage.storage.page",
  moorageStorageAsk: "moorage.storage.ask",
  moorageStorageRemove: "moorage.storage.remove",
  moorageStorageSetFolder: "moorage.storage.setFolder",
} as const;

/**
 * What else speaks against removing a checkout: something half done in Git, commits on no branch,
 * changes Git was told not to report, a repository in its builds, or that it couldn't be told.
 */
export const StorageUnfinished = Schema.NullOr(
  Schema.Literals(["half-done", "no-branch", "hidden", "repository", "unclear"]),
);

/** What the app found on a disk. Bytes everywhere, and times are Unix seconds. */
export const StorageEntry = Schema.Struct({
  /** Means nothing outside this server's run. */
  id: Schema.String,
  /**
   * `folder` is one the app doesn't know enough about to offer it for removal, and `builds` one
   * that several projects build into. Builds inside a clone or worktree are part of that.
   */
  kind: Schema.Literals(["clone", "worktree", "temporary", "builds", "folder"]),
  projectId: Schema.NullOr(ProjectId),
  project: Schema.NullOr(Schema.String),
  /** Absent for people who may only look, as are the thread and the branch. */
  path: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: ThreadId, title: Schema.String }))),
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Null where no thread uses it. */
  threadState: Schema.NullOr(Schema.Literals(["open", "finished", "deleted"])),
  lastUsed: Schema.NullOr(NonNegativeInt),
  /** Whether it is in the one folder the owner chose. */
  isInFolder: Schema.Boolean,
  /** Which of the page's disks holds it. */
  disk: Schema.NullOr(Schema.String),
  measured: Schema.NullOr(
    Schema.Struct({
      at: NonNegativeInt,
      bytes: NonNegativeInt,
      /** Part of `bytes` that other folders use as well, so it stays when this goes. */
      shared: NonNegativeInt,
      /** Of which builds, which a project makes again. */
      builds: NonNegativeInt,
      /** The disk can share contents between files without telling. */
      isUpTo: Schema.Boolean,
      /** Files changed or added since the last commit. Null when it couldn't be told. */
      uncommitted: Schema.NullOr(NonNegativeInt),
      /** Files and folders Git was told to leave out, besides builds and installed packages. */
      ignored: Schema.NullOr(NonNegativeInt),
      /** Commits that were pushed to no other computer. Null when it couldn't be told. */
      unpushed: Schema.NullOr(NonNegativeInt),
      unfinished: StorageUnfinished,
    }),
  ),
  /** Something in it couldn't be read, such as a path that is too long. */
  couldNotMeasure: Schema.Boolean,
  /** Why temporary files aren't cleared by themselves, also when their time comes. */
  stays: Schema.NullOr(Schema.Literals(["repository", "read-only"])),
  isInUse: Schema.Boolean,
  /** A folder of a project in the app. */
  isProject: Schema.Boolean,
  worktrees: NonNegativeInt,
  canRemove: Schema.Boolean,
  /** The same for only the builds in it. */
  canRemoveBuilds: Schema.Boolean,
  /** What happens to it at this moment. */
  now: Schema.NullOr(Schema.Literals(["measuring", "removing"])),
});
export type StorageEntry = typeof StorageEntry.Type;

export const StorageDisk = Schema.Struct({
  id: Schema.String,
  /** Absent for people who may only look. */
  path: Schema.optionalKey(Schema.String),
  total: NonNegativeInt,
  free: NonNegativeInt,
  /** Holds the one folder. */
  isMain: Schema.Boolean,
});
export type StorageDisk = typeof StorageDisk.Type;

export const StorageTemporary = Schema.Struct({
  /**
   * Why agents keep the folder for temporary files they have by themselves: the path of the one
   * folder is too long for programs they start, or it is in memory, not there or not writable.
   */
  problem: Schema.NullOr(Schema.Literals(["too-long", "in-memory", "not-there", "not-writable"])),
  /** Whether files of finished threads are cleared by themselves on this system. */
  clearsItself: Schema.Boolean,
});
export type StorageTemporary = typeof StorageTemporary.Type;

export const StorageRustProject = Schema.Struct({ id: ProjectId, name: Schema.String });

export const StorageOverview = Schema.Struct({
  /** The one folder, also when nobody chose it. Absent for people who may only look. */
  folder: Schema.optionalKey(Schema.String),
  isFolderChosen: Schema.Boolean,
  disks: Schema.Array(StorageDisk),
  temporary: StorageTemporary,
  /** Null where the computer doesn't send all Rust builds to one folder. */
  rust: Schema.NullOr(Schema.Struct({ projects: Schema.Array(StorageRustProject) })),
  /** Still looking for folders, so the list isn't whole. */
  isSearching: Schema.Boolean,
  /**
   * Folders whose removal was cut off, and that have another name since: something else has theirs
   * by now, or not all could be deleted. Empty for people who may only look.
   */
  aside: Schema.Array(
    Schema.Struct({
      folder: Schema.String,
      now: Schema.String,
      isPartlyDeleted: Schema.Boolean,
    }),
  ),
  /** Files that should say so, and can't be read. Empty for people who may only look, too. */
  damagedNotes: Schema.Array(Schema.String),
});
export type StorageOverview = typeof StorageOverview.Type;

/** The first one is complete. Later ones hold what changed. */
export const StoragePageUpdate = Schema.Struct({
  overview: Schema.optionalKey(StorageOverview),
  /** New ones, and others whole in place of the ones with the same ID. */
  entries: Schema.Array(StorageEntry),
  gone: Schema.Array(Schema.String),
});
export type StoragePageUpdate = typeof StoragePageUpdate.Type;

/** All of it, or only the builds in it. */
export const StorageRemovePart = Schema.Literals(["all", "builds"]);
export type StorageRemovePart = typeof StorageRemovePart.Type;

/** Why something stays. */
export const StorageRefusal = Schema.Struct({
  reason: Schema.Literals([
    "switched-off",
    "gone",
    "not-known",
    "program",
    "agent",
    "terminal",
    "project",
    "worktrees",
    "commits",
    "stash",
    "half-done",
    "submodule",
    "repository-inside",
    "several-repositories",
    "link",
    "locked",
    "not-ignored",
    "nothing",
    "read-only",
    "unclear",
  ]),
  count: Schema.optionalKey(NonNegativeInt),
  /** Programs that have it open, or what Git said. */
  names: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type StorageRefusal = typeof StorageRefusal.Type;

export const StorageAnswer = Schema.Struct({
  /** Empty when it may go. */
  refusals: Schema.Array(StorageRefusal),
  /** What is lost for good. */
  loses: Schema.Struct({
    /** Files with changes that were never committed. */
    uncommitted: Schema.Array(Schema.String),
    uncommittedCount: NonNegativeInt,
    /** Files Git was told to leave out, such as `.env`, and folders with only such files. */
    ignored: Schema.Array(Schema.String),
    ignoredCount: NonNegativeInt,
    /** What older versions of commits say that are only here, and whose change isn't elsewhere. */
    commits: Schema.Array(Schema.String),
    commitsCount: NonNegativeInt,
    /** Tags that aren't on the server a clone came from, or couldn't be compared with it. */
    tags: Schema.Array(Schema.String),
    tagsCount: NonNegativeInt,
    /** What somebody put into `.git` of a clone, such as hooks. */
    gitFiles: Schema.Array(Schema.String),
    /** Folders with builds, which are made again. */
    builds: Schema.Array(Schema.Struct({ folder: Schema.String, bytes: NonNegativeInt })),
    /** Everything in it, for temporary files. */
    files: NonNegativeInt,
  }),
  /** Commits that aren't pushed, but stay in the clone this worktree belongs to. */
  keptCommits: NonNegativeInt,
  hasOpenThread: Schema.Boolean,
  /** The clone is set up to lend its contents to others, which can't all be known. */
  mayLend: Schema.Boolean,
  /** Given back to `remove`, which refuses when what would be lost is no longer this. */
  proof: Schema.String,
});
export type StorageAnswer = typeof StorageAnswer.Type;

export const StorageAskInput = Schema.Struct({ id: Schema.String, part: StorageRemovePart });
export type StorageAskInput = typeof StorageAskInput.Type;

export const StorageRemoveInput = Schema.Struct({
  ...StorageAskInput.fields,
  proof: Schema.String,
});
export type StorageRemoveInput = typeof StorageRemoveInput.Type;

export const StorageSetFolderInput = Schema.Struct({
  /** Empty for the server's own data folder. */
  folder: Schema.String.check(Schema.isMaxLength(4096)),
});
export type StorageSetFolderInput = typeof StorageSetFolderInput.Type;

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  reason: Schema.Literals([
    "refused",
    "changed",
    "failed",
    "not-absolute",
    "whole-disk",
    "in-repository",
    "in-memory",
    "not-writable",
    "locked-setting",
  ]),
  refusals: Schema.optionalKey(Schema.Array(StorageRefusal)),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "refused":
        return "That can't be removed now.";
      case "changed":
        return "It changed since you were asked, so nothing was removed.";
      case "failed":
        return "That didn't work on this computer.";
      case "not-absolute":
        return "The folder must be a full path on this computer.";
      case "whole-disk":
        return "The folder can't be a whole disk.";
      case "in-repository":
        return "The folder can't be inside a Git repository.";
      case "in-memory":
        return "That folder is kept in memory, not on a disk.";
      case "not-writable":
        return "The folder can't be made or written to.";
      case "locked-setting":
        return "Your organization set this folder.";
    }
  }
}

const changeError = Schema.Union([StorageError, EnvironmentAuthorizationError]);

export const MoorageStorageRpcs = [
  Rpc.make(MOORAGE_STORAGE_WS_METHODS.moorageStoragePage, {
    payload: Schema.Struct({
      /** Only the overview, again and again. Nothing is looked for or measured for that. */
      isBrief: Schema.optionalKey(Schema.Boolean),
    }),
    success: StoragePageUpdate,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(MOORAGE_STORAGE_WS_METHODS.moorageStorageAsk, {
    payload: StorageAskInput,
    success: StorageAnswer,
    error: changeError,
  }),
  Rpc.make(MOORAGE_STORAGE_WS_METHODS.moorageStorageRemove, {
    payload: StorageRemoveInput,
    error: changeError,
  }),
  Rpc.make(MOORAGE_STORAGE_WS_METHODS.moorageStorageSetFolder, {
    payload: StorageSetFolderInput,
    error: changeError,
  }),
] as const;
