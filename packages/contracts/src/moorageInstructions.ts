import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { MoorageProductSlug, MoorageProductsUnavailableError } from "./moorageProducts.ts";
import { MoorageWorkActor } from "./moorageWork.ts";

export const MOORAGE_INSTRUCTIONS_WS_METHODS = {
  moorageInstructionsSubscribe: "moorage.instructions.subscribe",
  moorageInstructionsGet: "moorage.instructions.get",
  moorageInstructionsVersion: "moorage.instructions.version",
  moorageInstructionsSave: "moorage.instructions.save",
  moorageInstructionsOfThread: "moorage.instructions.ofThread",
  moorageInstructionsWaiting: "moorage.instructions.waiting",
  moorageInstructionsDecide: "moorage.instructions.decide",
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

export const MoorageInstructionsReason = TrimmedNonEmptyString.check(Schema.isMaxLength(1_000));

/** New text an agent wrote. It changes nothing until a person approves it. */
export const MoorageInstructionsSuggestion = Schema.Struct({
  id: PositiveInt,
  /** The version the agent wrote it from. */
  base: NonNegativeInt,
  text: Schema.String,
  reason: Schema.String,
  by: MoorageWorkActor,
  /** Epoch milliseconds. */
  at: NonNegativeInt,
  /** It took the place of one its thread suggested before. */
  replaces: Schema.Boolean,
});
export type MoorageInstructionsSuggestion = typeof MoorageInstructionsSuggestion.Type;

export const MoorageInstructions = Schema.Struct({
  owner: MoorageInstructionsOwner,
  text: Schema.String,
  /** 0 before the first save. Send it back with a change, so a newer text is not overwritten. */
  version: NonNegativeInt,
  /** Newest first. One an agent wrote was approved by a person. */
  versions: Schema.Array(MoorageInstructionsVersion),
  /** Those that wait for a person, oldest first. */
  suggestions: Schema.Array(MoorageInstructionsSuggestion),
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

/** The Products and Projects with suggestions that wait, to point to them where people are. */
export const MoorageInstructionsWaiting = Schema.Struct({
  owners: Schema.Array(
    Schema.Struct({
      ...MoorageInstructionsOwner.fields,
      count: PositiveInt,
      /** Oldest first, each with the thread it came from. A server from before this leaves it out. */
      suggestions: Schema.optionalKey(
        Schema.Array(Schema.Struct({ id: PositiveInt, thread: MoorageWorkActor.fields.thread })),
      ),
    }),
  ),
});
export type MoorageInstructionsWaiting = typeof MoorageInstructionsWaiting.Type;

export const MoorageInstructionsDecideInput = Schema.Struct({
  suggestion: PositiveInt,
  decision: Schema.Literals(["approve", "reject"]),
  /** The `version` in use when the person decided, so an approval never replaces a newer one. */
  expectedVersion: NonNegativeInt,
});
export type MoorageInstructionsDecideInput = typeof MoorageInstructionsDecideInput.Type;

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

export const MoorageInstructionsOfThreadInput = Schema.Struct({ threadId: ThreadId });
export type MoorageInstructionsOfThreadInput = typeof MoorageInstructionsOfThreadInput.Type;

export const MoorageThreadInstructions = Schema.Struct({
  /** False where the server has none to give: it keeps no Products and holds no copy of them. */
  kept: Schema.Boolean,
  /** Its storage did not open or answer, so what it has to give is not known. */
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
  /** `received` is what the thread it was forked from got, as it has had no turn of its own yet. */
  forked: Schema.Boolean,
  /** What its next turn gets, where that differs. */
  next: Schema.NullOr(Schema.Array(MoorageThreadInstruction)),
});
export type MoorageThreadInstructions = typeof MoorageThreadInstructions.Type;

export const MoorageInstructionsSubscribeInput = Schema.Struct({});

/**
 * Sent once on subscribing, after each change and when a thread was told something new; what shows
 * instructions then reads them again. Each number is higher than the one before.
 */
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

export class MoorageInstructionsSuggestionGoneError extends Schema.TaggedError<MoorageInstructionsSuggestionGoneError>()(
  "MoorageInstructionsSuggestionGoneError",
  { suggestion: PositiveInt },
) {
  override get message(): string {
    return "This suggestion was decided or replaced somewhere else.";
  }
}

const readError = Schema.Union([
  MoorageInstructionsNotFoundError,
  MoorageProductsUnavailableError,
  EnvironmentAuthorizationError,
]);

export const MoorageInstructionsRpcs = [
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsWaiting, {
    payload: Schema.Struct({}),
    success: MoorageInstructionsWaiting,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsDecide, {
    payload: MoorageInstructionsDecideInput,
    success: MoorageInstructions,
    error: Schema.Union([
      MoorageInstructionsNotFoundError,
      MoorageInstructionsChangedError,
      MoorageInstructionsSuggestionGoneError,
      MoorageProductsUnavailableError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(MOORAGE_INSTRUCTIONS_WS_METHODS.moorageInstructionsOfThread, {
    payload: MoorageInstructionsOfThreadInput,
    success: MoorageThreadInstructions,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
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
