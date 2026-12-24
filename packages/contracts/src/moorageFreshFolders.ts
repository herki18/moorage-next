import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Moorage Next: every new thread in a project starts in a fresh folder of its own, made from the
 * latest base branch. A computer makes them as T3 Code's worktrees of its checkout, or as full
 * copies of it (`copy`).
 */
export const FreshFolderMakeAs = Schema.Literals(["copy", "worktree"]);
export type FreshFolderMakeAs = typeof FreshFolderMakeAs.Type;

/** Where full copies go below a computer's code folder when no location is set. */
export const FRESH_FOLDERS_DEFAULT_SUBFOLDER = "threads";

export const MOORAGE_FRESH_FOLDERS_WS_METHODS = {
  moorageFreshFoldersList: "moorage.freshFolders.list",
  moorageFreshFoldersInspect: "moorage.freshFolders.inspect",
  moorageFreshFoldersStartAnyway: "moorage.freshFolders.startAnyway",
} as const;

const FolderPath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

/** A full copy made for a thread. */
export const MoorageFreshFolder = Schema.Struct({
  path: FolderPath,
  /** The thread working in it, archived ones included; null once that thread is deleted. */
  threadId: Schema.NullOr(ThreadId),
  archived: Schema.Boolean,
  branch: Schema.NullOr(Schema.String),
  /** Commits on no remote, on any of its branches. Null when Git could not tell. */
  unpushedCommits: Schema.NullOr(NonNegativeInt),
  /** Files changed or added and not committed. Null when Git could not tell. */
  localChanges: Schema.NullOr(Schema.Boolean),
  /** A rebase, merge or bisect in it is not finished. Null when it could not be told. */
  halfDone: Schema.NullOr(Schema.Boolean),
  /** Stashed changes that go with it. Null when Git could not tell. */
  stashes: Schema.NullOr(NonNegativeInt),
  /** A submodule or repository in it has work that is only there. Null when it could not be told. */
  submoduleWork: Schema.NullOr(Schema.Boolean),
  /** Other checkouts in it, or whose repository is in it. Null when Git could not tell. */
  worktrees: Schema.NullOr(NonNegativeInt),
  ignoredFiles: Schema.Array(Schema.String),
  ignoredFileCount: Schema.NullOr(NonNegativeInt),
  /** Its commits are all in the branch it started from on the remote. */
  merged: Schema.Boolean,
});
export type MoorageFreshFolder = typeof MoorageFreshFolder.Type;

export const MoorageFreshFoldersListInput = Schema.Struct({ projectId: ProjectId });
export type MoorageFreshFoldersListInput = typeof MoorageFreshFoldersListInput.Type;

export const MoorageFreshFoldersList = Schema.Struct({
  folders: Schema.Array(MoorageFreshFolder),
});
export type MoorageFreshFoldersList = typeof MoorageFreshFoldersList.Type;

export const MoorageFreshFolderInspectInput = Schema.Struct({ path: FolderPath });
export type MoorageFreshFolderInspectInput = typeof MoorageFreshFolderInspectInput.Type;

/** A thread whose folder this is. */
export const MoorageFreshFolderUser = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  archived: Schema.Boolean,
  /** An agent is working in the folder now. */
  working: Schema.Boolean,
});
export type MoorageFreshFolderUser = typeof MoorageFreshFolderUser.Type;

/** What deleting a thread's folder would lose, and who works in it. */
export const MoorageFreshFolderInspection = Schema.Struct({
  freshFolder: Schema.Boolean,
  madeAs: Schema.NullOr(FreshFolderMakeAs),
  branch: Schema.NullOr(Schema.String),
  /**
   * Commits deleting the folder loses: a full copy's on no remote, a worktree's on no branch.
   * Null when Git cannot tell.
   */
  unpushedCommits: Schema.NullOr(NonNegativeInt),
  /** Files changed or added and not committed, which deleting the folder loses. Null when Git cannot tell. */
  localChanges: Schema.NullOr(Schema.Boolean),
  /** A rebase, merge or bisect in it is not finished. Null when it could not be told. */
  halfDone: Schema.NullOr(Schema.Boolean),
  /** Stashed changes deleting the folder loses. Null when Git cannot tell. */
  stashes: Schema.NullOr(NonNegativeInt),
  /** A submodule or repository in it has work that is only there. Null when it could not be told. */
  submoduleWork: Schema.NullOr(Schema.Boolean),
  /** Other checkouts that go or stop working with the folder. Null when Git cannot tell. */
  worktrees: Schema.NullOr(NonNegativeInt),
  /** The first few files and folders in it that Git ignores, such as `.env`. Installs and builds are left out. */
  ignoredFiles: Schema.Array(Schema.String),
  /** How many there are. Null when Git cannot tell. */
  ignoredFileCount: Schema.NullOr(NonNegativeInt),
  threads: Schema.Array(MoorageFreshFolderUser),
});
export type MoorageFreshFolderInspection = typeof MoorageFreshFolderInspection.Type;

/** The thread's next retry starts its agent without running setup again. */
export const MoorageFreshFolderStartAnywayInput = Schema.Struct({ threadId: ThreadId });
export type MoorageFreshFolderStartAnywayInput = typeof MoorageFreshFolderStartAnywayInput.Type;

export class MoorageFreshFolderError extends Schema.TaggedError<MoorageFreshFolderError>()(
  "MoorageFreshFolderError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const errors = Schema.Union([MoorageFreshFolderError, EnvironmentAuthorizationError]);

export const MoorageFreshFoldersRpcs = [
  Rpc.make(MOORAGE_FRESH_FOLDERS_WS_METHODS.moorageFreshFoldersList, {
    payload: MoorageFreshFoldersListInput,
    success: MoorageFreshFoldersList,
    error: errors,
  }),
  Rpc.make(MOORAGE_FRESH_FOLDERS_WS_METHODS.moorageFreshFoldersInspect, {
    payload: MoorageFreshFolderInspectInput,
    success: MoorageFreshFolderInspection,
    error: errors,
  }),
  Rpc.make(MOORAGE_FRESH_FOLDERS_WS_METHODS.moorageFreshFoldersStartAnyway, {
    payload: MoorageFreshFolderStartAnywayInput,
    success: Schema.Void,
    error: errors,
  }),
] as const;
