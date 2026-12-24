import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Moorage Next: what T3 Code's worktrees need beside their own calls. */
export const MOORAGE_THREAD_FOLDERS_WS_METHODS = {
  moorageThreadFoldersInspect: "moorage.threadFolders.inspect",
  moorageThreadFoldersStartAnyway: "moorage.threadFolders.startAnyway",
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
  /** Files changed or added and not committed. */
  localChanges: Schema.NullOr(Schema.Boolean),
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
] as const;
