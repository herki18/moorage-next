import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Moorage Next: what T3 Code's worktrees need beside their own calls. */
export const MOORAGE_THREAD_FOLDERS_WS_METHODS = {
  moorageThreadFoldersInspect: "moorage.threadFolders.inspect",
  moorageThreadFoldersStartAnyway: "moorage.threadFolders.startAnyway",
  moorageThreadFoldersMain: "moorage.threadFolders.main",
  moorageThreadFoldersPutBack: "moorage.threadFolders.putBack",
} as const;

export const MoorageThreadFolderInspectInput = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type MoorageThreadFolderInspectInput = typeof MoorageThreadFolderInspectInput.Type;

/**
 * What deleting a thread's worktree loses. Its branches and stashes stay in the project's folder.
 * Null anywhere means it could not be told, which must not pass for nothing.
 */
export const MoorageThreadFolderWork = Schema.Struct({
  /** The branch it is on, which stays. */
  branch: Schema.NullOr(Schema.String),
  /** The first few files and folders changed or added and not committed. */
  changedFiles: Schema.Array(Schema.String),
  /** How many there are. */
  changedFileCount: Schema.NullOr(NonNegativeInt),
  /** A rebase, merge or bisect in it is not finished. */
  halfDone: Schema.NullOr(Schema.Boolean),
  /** Commits on no branch, tag or remote. */
  looseCommits: Schema.NullOr(NonNegativeInt),
  /** A submodule or repository in it has work that is only there. */
  submoduleWork: Schema.NullOr(Schema.Boolean),
  /** Other worktrees inside it. */
  worktrees: Schema.NullOr(NonNegativeInt),
  /** The first few files and folders in it that Git ignores, such as `.env`. Installs and builds are left out. */
  ignoredFiles: Schema.Array(Schema.String),
  /** How many there are. */
  ignoredFileCount: Schema.NullOr(NonNegativeInt),
});
export type MoorageThreadFolderWork = typeof MoorageThreadFolderWork.Type;

/** The thread's next retry starts its agent without running setup again. */
export const MoorageThreadFolderStartAnywayInput = Schema.Struct({ threadId: ThreadId });
export type MoorageThreadFolderStartAnywayInput = typeof MoorageThreadFolderStartAnywayInput.Type;

/** A Project's own folder on a computer, and the branch that belongs in it. */
export const MoorageMainFolderInput = Schema.Struct({
  projectId: ProjectId,
  branch: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
});
export type MoorageMainFolderInput = typeof MoorageMainFolderInput.Type;

export const MoorageMainFolder = Schema.Struct({
  /** The branch it is on, null when it is on none. */
  branch: Schema.NullOr(Schema.String),
  /**
   * How many commits of the branch that belongs in it the folder does not have, as last fetched.
   * Null when it is on that branch, and when it could not be told.
   */
  behind: Schema.NullOr(NonNegativeInt),
});
export type MoorageMainFolder = typeof MoorageMainFolder.Type;

export const MoorageMainFolderPutBack = Schema.Struct({
  /** Commits only this computer's copy of the branch has. With any, it is left as it was. */
  ownCommits: NonNegativeInt,
  /** Git's words when the folder is on its branch but not at the newest version. */
  problem: Schema.NullOr(Schema.String),
});
export type MoorageMainFolderPutBack = typeof MoorageMainFolderPutBack.Type;

/** Why a folder was not put back on its branch. It is as it was. */
export class MoorageMainFolderError extends Schema.TaggedError<MoorageMainFolderError>()(
  "MoorageMainFolderError",
  {
    reason: Schema.Literals([
      "agent-working",
      "unsaved-files",
      "half-done",
      "loose-commits",
      "unreachable",
      "branch-elsewhere",
      "failed",
    ]),
    /** What is in the way: the files, the folder that has the branch, or Git's own words. */
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class MoorageThreadFolderError extends Schema.TaggedError<MoorageThreadFolderError>()(
  "MoorageThreadFolderError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const errors = Schema.Union([MoorageThreadFolderError, EnvironmentAuthorizationError]);

export const MoorageThreadFoldersRpcs = [
  Rpc.make(MOORAGE_THREAD_FOLDERS_WS_METHODS.moorageThreadFoldersInspect, {
    payload: MoorageThreadFolderInspectInput,
    /** Null for a folder this computer keeps no threads in. */
    success: Schema.NullOr(MoorageThreadFolderWork),
    error: errors,
  }),
  Rpc.make(MOORAGE_THREAD_FOLDERS_WS_METHODS.moorageThreadFoldersStartAnyway, {
    payload: MoorageThreadFolderStartAnywayInput,
    success: Schema.Void,
    error: errors,
  }),
  Rpc.make(MOORAGE_THREAD_FOLDERS_WS_METHODS.moorageThreadFoldersMain, {
    payload: MoorageMainFolderInput,
    /** Null for a folder that is no repository, or a worktree of another checkout. */
    success: Schema.NullOr(MoorageMainFolder),
    error: errors,
  }),
  Rpc.make(MOORAGE_THREAD_FOLDERS_WS_METHODS.moorageThreadFoldersPutBack, {
    payload: MoorageMainFolderInput,
    success: MoorageMainFolderPutBack,
    error: Schema.Union([
      MoorageMainFolderError,
      MoorageThreadFolderError,
      EnvironmentAuthorizationError,
    ]),
  }),
] as const;
