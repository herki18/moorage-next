import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Why a clone could not start or finish, for a plain message. Absent means another reason, whose
 * detail is still in the error text.
 */
export const CheckoutFailure = Schema.Literals([
  "no-access",
  "unreachable",
  "no-space",
  "destination-taken",
  /** The destination already holds a checkout of the same repository. */
  "existing-checkout",
]);
export type CheckoutFailure = typeof CheckoutFailure.Type;

export const CHECKOUT_SETUP_COMMAND_MAX_LENGTH = 1000;
export const CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH = 400;
export const CHECKOUT_SETUP_OUTPUT_LINES = 8;

/** Setup run once in a new checkout, after its clone is done. */
export const CheckoutSetupSnapshot = Schema.Struct({
  phase: Schema.Literals(["running", "done", "failed", "cancelled"]),
  command: Schema.String.check(Schema.isMaxLength(CHECKOUT_SETUP_COMMAND_MAX_LENGTH)),
  /** The last lines it printed. */
  output: Schema.Array(
    Schema.String.check(Schema.isMaxLength(CHECKOUT_SETUP_OUTPUT_LINE_MAX_LENGTH)),
  ).check(Schema.isMaxLength(CHECKOUT_SETUP_OUTPUT_LINES)),
  exitCode: Schema.NullOr(Schema.Int),
  /** Why it could not run at all. */
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(CHECKOUT_SETUP_COMMAND_MAX_LENGTH))),
});
export type CheckoutSetupSnapshot = typeof CheckoutSetupSnapshot.Type;

/**
 * Asks for setup once the clone is done: the repository's own t3.json worktree setup script when
 * it has one, otherwise `command`.
 */
export const CheckoutSetupRequest = Schema.Struct({
  command: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * False leaves the checkout itself alone: a thread is about to start in a worktree of it, and
   * setup runs there. Either way `command` becomes the project's worktree setup script.
   */
  inCheckout: Schema.optionalKey(Schema.Boolean),
});
export type CheckoutSetupRequest = typeof CheckoutSetupRequest.Type;

/** Where a computer's Project code goes when its "Add project starts in" setting is empty. */
export const DEFAULT_CODE_FOLDER = "~/code";

/** Why a computer refuses a code folder, as `ServerSettingsError` operations. */
export const CODE_FOLDER_REFUSALS = [
  "code-folder-not-absolute",
  "code-folder-missing",
  "code-folder-not-folder",
  "code-folder-not-writable",
] as const;
export type CodeFolderRefusal = (typeof CODE_FOLDER_REFUSALS)[number];

export const isCodeFolderRefusal = (operation: string): operation is CodeFolderRefusal =>
  (CODE_FOLDER_REFUSALS as ReadonlyArray<string>).includes(operation);

/** The server's English; clients show their own translation of the same reasons. */
export function codeFolderRefusalMessage(refusal: CodeFolderRefusal, path: string): string {
  switch (refusal) {
    case "code-folder-not-absolute":
      return `The code folder must be a full path or start with ~/: ${path}`;
    case "code-folder-missing":
      return `The folder does not exist: ${path}`;
    case "code-folder-not-folder":
      return `That is a file, not a folder: ${path}`;
    case "code-folder-not-writable":
      return `This computer cannot write to the folder: ${path}`;
  }
}
