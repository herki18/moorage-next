import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { EnvironmentId, NonNegativeInt } from "./baseSchemas.ts";

/**
 * Which server is the main one: it alone saves Work Items, skills, Products and their
 * instructions, and every other server and app asks it.
 */
export const MOORAGE_MAIN_SERVER_WS_METHODS = {
  moorageMainServerSubscribe: "moorage.mainServer.subscribe",
  moorageMainServerChoose: "moorage.mainServer.choose",
} as const;

/** How much a server's own lists hold. */
export const MoorageListSizes = Schema.Struct({
  products: NonNegativeInt,
  workItems: NonNegativeInt,
  skills: NonNegativeInt,
  /** Anything else a person could miss, such as a Milestone or a removed Project's instructions. */
  more: NonNegativeInt,
});
export type MoorageListSizes = typeof MoorageListSizes.Type;

/** The name of the lists, wherever they are. It goes with them when the job of main server moves. */
export const MoorageMainServerId = Schema.String.check(Schema.isMaxLength(128));

/** Which server is the main one, as one that asks it knows it. */
export const MoorageChosenMainServer = Schema.Struct({
  id: MoorageMainServerId,
  environmentId: EnvironmentId,
  label: Schema.String.check(Schema.isMaxLength(256)),
  /**
   * Epoch milliseconds when a person gave it the job; 0 when that was found by itself. Of two
   * servers that have it for the same lists, the later one counts.
   */
  chosenAt: NonNegativeInt,
  /** The lists a person left for these ones. */
  over: Schema.Array(MoorageMainServerId).check(Schema.isMaxLength(200)),
});
export type MoorageChosenMainServer = typeof MoorageChosenMainServer.Type;

/** A server saying of itself that it is the main one. */
export const MoorageMainServerClaim = Schema.Struct({
  ...MoorageChosenMainServer.fields,
  /** Epoch milliseconds since when there are such lists. */
  since: NonNegativeInt,
  has: MoorageListSizes,
});
export type MoorageMainServerClaim = typeof MoorageMainServerClaim.Type;

export const MoorageMainServerState = Schema.Struct({
  /** This server is the main one. */
  here: Schema.Boolean,
  /** The other server it asks; null on the main server, and where none is known. */
  main: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  /**
   * It was a main server, joined another one, and a person ended the link to that. It starts using
   * lists of its own only when a person says so.
   */
  leftAlone: Schema.Boolean,
  /**
   * What this server's own lists hold. On one that asks another server they are kept and not used.
   * Null where their storage did not open.
   */
  own: Schema.NullOr(MoorageListSizes),
  /** Linked servers with lists of their own, as long as nobody has said which ones to use. */
  others: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      /** Null when only a third server told of it. */
      has: Schema.NullOr(MoorageListSizes),
    }),
  ),
});
export type MoorageMainServerState = typeof MoorageMainServerState.Type;

export const MoorageMainServerChooseInput = Schema.Struct({
  /** This server itself, or one of `others`. */
  environmentId: EnvironmentId,
});
export type MoorageMainServerChooseInput = typeof MoorageMainServerChooseInput.Type;

export class MoorageMainServerError extends Schema.TaggedError<MoorageMainServerError>()(
  "MoorageMainServerError",
  {
    reason: Schema.Literals(["unavailable", "not-offered"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "unavailable"
      ? "This server could not save which one is the main server. Nothing was changed; its log says more."
      : "That server no longer says that it has lists of its own. Nothing was changed.";
  }
}

export const MoorageMainServerRpcs = [
  /** The state now, then after each change. */
  Rpc.make(MOORAGE_MAIN_SERVER_WS_METHODS.moorageMainServerSubscribe, {
    payload: Schema.Struct({}),
    success: MoorageMainServerState,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  /** Says whose lists every linked server uses. Nothing is merged or deleted. */
  Rpc.make(MOORAGE_MAIN_SERVER_WS_METHODS.moorageMainServerChoose, {
    payload: MoorageMainServerChooseInput,
    success: MoorageMainServerState,
    error: Schema.Union([MoorageMainServerError, EnvironmentAuthorizationError]),
  }),
] as const;
