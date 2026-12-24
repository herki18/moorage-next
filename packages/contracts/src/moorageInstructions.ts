import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, PositiveInt, ThreadId } from "./baseSchemas.ts";
import { MoorageProductSlug, MoorageProductsUnavailableError } from "./moorageProducts.ts";
import { MoorageWorkActor } from "./moorageWork.ts";

export const MOORAGE_INSTRUCTIONS_WS_METHODS = {
  moorageInstructionsSubscribe: "moorage.instructions.subscribe",
  moorageInstructionsGet: "moorage.instructions.get",
  moorageInstructionsVersion: "moorage.instructions.version",
  moorageInstructionsSave: "moorage.instructions.save",
  moorageInstructionsOfThread: "moorage.instructions.ofThread",
} as const;

/** In UTF-8. Codex cuts an entry over 4,000 bytes without saying so, and ours adds a heading. */
export const MOORAGE_INSTRUCTIONS_MAX_BYTES = 3_500;

/** The text as it is kept, sent and counted. */
export const moorageInstructionsText = (written: string): string =>
  written.replaceAll(/\r\n?/g, "\n").trim();

const encoder = new TextEncoder();
export const moorageInstructionsBytes = (written: string): number =>
  encoder.encode(moorageInstructionsText(written)).length;

/** The Product or Project the instructions are written on. */
export const MoorageInstructionsOwner = Schema.Struct({
  kind: Schema.Literals(["product", "project"]),
  slug: MoorageProductSlug,
});
export type MoorageInstructionsOwner = typeof MoorageInstructionsOwner.Type;

export const MoorageInstructionsVersion = Schema.Struct({
  version: PositiveInt,
  by: MoorageWorkActor,
  /** Epoch milliseconds. */
  at: NonNegativeInt,
  /** Saved without text, which ends the instructions. */
  empty: Schema.Boolean,
});
export type MoorageInstructionsVersion = typeof MoorageInstructionsVersion.Type;

export const MoorageInstructions = Schema.Struct({
  owner: MoorageInstructionsOwner,
  text: Schema.String,
  /** 0 before the first save. Send it back with a change, so a newer text is not overwritten. */
  version: NonNegativeInt,
  /** Newest first. */
  versions: Schema.Array(MoorageInstructionsVersion),
});
export type MoorageInstructions = typeof MoorageInstructions.Type;

export const MoorageInstructionsGetInput = Schema.Struct({ owner: MoorageInstructionsOwner });
export type MoorageInstructionsGetInput = typeof MoorageInstructionsGetInput.Type;

export const MoorageInstructionsVersionInput = Schema.Struct({
  owner: MoorageInstructionsOwner,
  version: PositiveInt,
});
export type MoorageInstructionsVersionInput = typeof MoorageInstructionsVersionInput.Type;

export const MoorageInstructionsVersionText = Schema.Struct({ text: Schema.String });
export type MoorageInstructionsVersionText = typeof MoorageInstructionsVersionText.Type;

export const MoorageInstructionsSaveInput = Schema.Struct({
  owner: MoorageInstructionsOwner,
  /** Longer text is let through to here, so the server can say how long it is. */
  text: Schema.String.check(Schema.isMaxLength(100_000)),
  /** The `version` the change was made from. */
  expectedVersion: NonNegativeInt,
});
export type MoorageInstructionsSaveInput = typeof MoorageInstructionsSaveInput.Type;

/** What a thread is given for one Product or Project. */
export const MoorageThreadInstruction = Schema.Struct({
  ...MoorageInstructionsOwner.fields,
  name: Schema.String,
  /** The Project's. */
  repository: Schema.optionalKey(Schema.String),
  /** 0 for a text the thread got before and that has ended since: `text` is empty then. */
  version: NonNegativeInt,
  text: Schema.String,
});
export type MoorageThreadInstruction = typeof MoorageThreadInstruction.Type;

export const MoorageInstructionsOfThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** Unused by the server; an app keys its answer on it, to ask again once a turn has started. */
  turn: Schema.optionalKey(Schema.String),
});
export type MoorageInstructionsOfThreadInput = typeof MoorageInstructionsOfThreadInput.Type;

export const MoorageThreadInstructions = Schema.Struct({
  /** False where the server has none to give: it keeps no Products and holds no copy of them. */
  kept: Schema.Boolean,
  /** With `kept` false: its storage did not open or answer, so whether it has any is not known. */
  unreadable: Schema.optionalKey(Schema.Boolean),
  /** Where they come from when the server only holds a copy. */
  copy: Schema.optionalKey(
    Schema.Struct({
      from: Schema.String,
      /** Epoch milliseconds when that server last said it is the newest. */
      confirmedAt: NonNegativeInt,
    }),
  ),
  /** Word for word what its last turn worked with. */
  received: Schema.Array(MoorageThreadInstruction),
  /** Epoch milliseconds of the turn that got it first; null before any did. */
  at: Schema.NullOr(NonNegativeInt),
  /** What its next turn gets, where that differs. */
  next: Schema.NullOr(Schema.Array(MoorageThreadInstruction)),
});
export type MoorageThreadInstructions = typeof MoorageThreadInstructions.Type;

export const MoorageInstructionsSubscribeInput = Schema.Struct({});

/** Sent once on subscribing and after each change; what shows instructions then reads them again. */
export const MoorageInstructionsChange = Schema.Struct({ revision: NonNegativeInt });
export type MoorageInstructionsChange = typeof MoorageInstructionsChange.Type;

export class MoorageInstructionsNotFoundError extends Schema.TaggedError<MoorageInstructionsNotFoundError>()(
  "MoorageInstructionsNotFoundError",
  { owner: MoorageInstructionsOwner, version: Schema.optionalKey(PositiveInt) },
) {
  override get message(): string {
    return this.version === undefined
      ? `This ${this.owner.kind} was removed somewhere else.`
      : `These instructions have no version ${this.version}.`;
  }
}

export class MoorageInstructionsChangedError extends Schema.TaggedError<MoorageInstructionsChangedError>()(
  "MoorageInstructionsChangedError",
  { owner: MoorageInstructionsOwner, version: NonNegativeInt },
) {
  override get message(): string {
    return "These instructions were changed somewhere else meanwhile, so yours are not saved.";
  }
}

export class MoorageInstructionsTooLongError extends Schema.TaggedError<MoorageInstructionsTooLongError>()(
  "MoorageInstructionsTooLongError",
  { bytes: PositiveInt },
) {
  override get message(): string {
    return `These instructions take ${this.bytes} bytes, and models get at most ${MOORAGE_INSTRUCTIONS_MAX_BYTES} whole. Shorten them.`;
  }
}

const readError = Schema.Union([
  MoorageInstructionsNotFoundError,
  MoorageProductsUnavailableError,
  EnvironmentAuthorizationError,
]);

export const MoorageInstructionsRpcs = [
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsOfThread, {
    payload: MoorageInstructionsOfThreadInput,
    success: MoorageThreadInstructions,
    error: EnvironmentAuthorizationError,
  }),
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsSubscribe, {
    payload: MoorageInstructionsSubscribeInput,
    success: MoorageInstructionsChange,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
    stream: true,
  }),
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsGet, {
    payload: MoorageInstructionsGetInput,
    success: MoorageInstructions,
    error: readError,
  }),
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsVersion, {
    payload: MoorageInstructionsVersionInput,
    success: MoorageInstructionsVersionText,
    error: readError,
  }),
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsSave, {
    payload: MoorageInstructionsSaveInput,
    success: MoorageInstructions,
    error: Schema.Union([
      MoorageInstructionsNotFoundError,
      MoorageInstructionsChangedError,
      MoorageInstructionsTooLongError,
      MoorageProductsUnavailableError,
      EnvironmentAuthorizationError,
    ]),
  }),
] as const;
