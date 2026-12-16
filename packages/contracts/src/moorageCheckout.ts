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
});
export type CheckoutSetupRequest = typeof CheckoutSetupRequest.Type;
