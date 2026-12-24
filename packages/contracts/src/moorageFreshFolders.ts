import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Moorage Next: every new thread in a project starts in a fresh folder of its own, made from the
 * latest base branch. A computer makes them as full copies of its checkout (`copy`), or as
 * worktrees of it.
 */
export const FreshFolderMakeAs = Schema.Literals(["copy", "worktree"]);
export type FreshFolderMakeAs = typeof FreshFolderMakeAs.Type;

/** Where fresh folders go below a computer's code folder when no location is set. */
export const FRESH_FOLDERS_DEFAULT_SUBFOLDER = "threads";

export const MOORAGE_FRESH_FOLDERS_WS_METHODS = {
  moorageFreshFoldersList: "moorage.freshFolders.list",
  moorageFreshFoldersInspect: "moorage.freshFolders.inspect",
  moorageFreshFoldersStartAnyway: "moorage.freshFolders.startAnyway",
} as const;

const FolderPath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

export const MoorageFreshFolder = Schema.Struct({
  path: FolderPath,
  madeAs: FreshFolderMakeAs,
  /** The thread working in it, archived ones included; null once that thread is deleted. */
  threadId: Schema.NullOr(ThreadId),
  archived: Schema.Boolean,
  branch: Schema.NullOr(Schema.String),
  /** Commits on no remote: a full copy's on any branch, a worktree's on its own. Null when Git could not tell. */
  unpushedCommits: Schema.NullOr(NonNegativeInt),
  /** Files changed or added and not committed. Null when Git could not tell. */
  localChanges: Schema.NullOr(Schema.Boolean),
  /** Stashed changes that go with it. Null when Git could not tell. */
  stashes: Schema.NullOr(NonNegativeInt),
  /** Other checkouts in it, or whose repository is in it. Null when Git could not tell. */
  worktrees: Schema.NullOr(NonNegativeInt),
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
   * Commits deleting the folder loses: a full copy's on no remote, a worktree's on no branch, and
   * its submodules'. Null when Git cannot tell.
   */
  unpushedCommits: Schema.NullOr(NonNegativeInt),
  /** Files changed or added and not committed, which deleting the folder loses. Null when Git cannot tell. */
  localChanges: Schema.NullOr(Schema.Boolean),
  /** Stashed changes deleting the folder loses. Null when Git cannot tell. */
  stashes: Schema.NullOr(NonNegativeInt),
  /** Other checkouts that go or stop working with the folder. Null when Git cannot tell. */
  worktrees: Schema.NullOr(NonNegativeInt),
  /** The first few ignored files and repositories in it, such as `.env`; whole folders are left out. */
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
