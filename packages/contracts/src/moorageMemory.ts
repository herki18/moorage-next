import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";

const limit = Schema.NullOr(NonNegativeInt).pipe(Schema.withDecodingDefault(Effect.succeed(null)));

/** The most memory agents may use. Null follows the computer. */
export const AgentMemorySetting = Schema.Struct({
  /** One agent and everything it starts. */
  oneAgentBytes: limit,
  allAgentsBytes: limit,
});
export type AgentMemorySetting = typeof AgentMemorySetting.Type;

/** What a patch leaves out stays as it is, so two people can change one limit each. */
export const AgentMemorySettingPatch = Schema.Struct({
  oneAgentBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  allAgentsBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});

export const MOORAGE_MEMORY_WS_METHODS = {
  moorageMemoryPage: "moorage.memory.page",
  moorageMemorySetLimit: "moorage.memory.setLimit",
} as const;

/** One limit, in bytes, with what the owner can choose from. */
export const AgentMemoryLimit = Schema.Struct({
  /** Null while nobody changed it, and it follows the computer. */
  chosen: Schema.NullOr(NonNegativeInt),
  /** What the setting comes to on this computer. */
  counts: NonNegativeInt,
  default: NonNegativeInt,
  least: NonNegativeInt,
  most: NonNegativeInt,
});
export type AgentMemoryLimit = typeof AgentMemoryLimit.Type;

const figures = {
  used: NonNegativeInt,
  /** Moved out to disk. Null where the system doesn't tell. */
  swap: Schema.NullOr(NonNegativeInt),
  /** What the system holds it to at this moment. */
  limit: Schema.NullOr(NonNegativeInt),
};

/** An agent that runs, with everything it started. */
export const AgentMemoryRow = Schema.Struct({
  ...figures,
  id: Schema.String,
  agent: Schema.String,
  /** Null for one that works for several threads. Absent for people who may only look. */
  thread: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type AgentMemoryRow = typeof AgentMemoryRow.Type;

export const AgentMemoryPage = Schema.Struct({
  /** Null where the system can't hold agents to a limit. */
  agents: Schema.NullOr(
    Schema.Struct({
      together: Schema.Struct(figures),
      /** The largest first. */
      each: Schema.Array(AgentMemoryRow),
      one: AgentMemoryLimit,
      all: AgentMemoryLimit,
      /** On Windows memory counts once it is reserved, so `used` can be more than is in use. */
      isReserved: Schema.Boolean,
      /** The system refused the last change, so `limit` tells what counts. */
      isRefused: Schema.Boolean,
      /** Below this much free on the whole computer, an agent's program that uses the most is ended. */
      keepsFree: Schema.optionalKey(NonNegativeInt),
      /** Programs that agents started and that the system lets no limit hold. */
      notHeld: Schema.optionalKey(Schema.Array(Schema.String)),
      /** The organization whose policy sets these limits. */
      managedBy: Schema.NullOr(Schema.String),
    }),
  ),
  /** The computer's own swap. Null where there is none or the system doesn't tell. */
  swap: Schema.NullOr(Schema.Struct({ used: NonNegativeInt, total: NonNegativeInt })),
  /** The organization whose policy sets the limit for builds. */
  buildsManagedBy: Schema.NullOr(Schema.String),
});
export type AgentMemoryPage = typeof AgentMemoryPage.Type;

/** What is over a new limit, so that the system may end programs at once. */
const overLimit = {
  /** Those that have too much each. */
  agents: Schema.Array(Schema.Struct({ id: Schema.String, used: NonNegativeInt })),
  /** What all use, if that is too much together. */
  together: Schema.NullOr(NonNegativeInt),
};
export const AgentMemoryOverLimit = Schema.Struct(overLimit);
export type AgentMemoryOverLimit = typeof AgentMemoryOverLimit.Type;

export const AgentMemorySetLimitInput = Schema.Struct({
  of: Schema.Literals(["one-agent", "all-agents", "builds"]),
  /** Null for the default. */
  bytes: Schema.NullOr(NonNegativeInt),
  /** What the person was shown and agreed to. It counts for no other agent, and for no more. */
  agreed: Schema.NullOr(AgentMemoryOverLimit),
});
export type AgentMemorySetLimitInput = typeof AgentMemorySetLimitInput.Type;

export const AgentMemorySetLimitResult = Schema.Union([
  Schema.TaggedStruct("Done", {}),
  /** Nothing was changed yet: agents use more than that. */
  Schema.TaggedStruct("WouldEnd", overLimit),
]);
export type AgentMemorySetLimitResult = typeof AgentMemorySetLimitResult.Type;

export class AgentMemoryControlError extends Schema.TaggedError<AgentMemoryControlError>()(
  "AgentMemoryControlError",
  {
    reason: Schema.Literals([
      "not-supported",
      "out-of-range",
      "managed",
      "refused",
      "kept-elsewhere",
      "failed",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-supported":
        return "This computer can't hold agents to a memory limit.";
      case "out-of-range":
        return "That limit doesn't fit this computer.";
      case "managed":
        return "Your organization sets this limit.";
      case "refused":
        return "The system refused the limit for now.";
      case "kept-elsewhere":
        return "This limit is kept elsewhere on this computer.";
      case "failed":
        return "Could not change the limit on this computer.";
    }
  }
}

export const MoorageMemoryRpcs = [
  Rpc.make(MOORAGE_MEMORY_WS_METHODS.moorageMemoryPage, {
    payload: Schema.Struct({}),
    success: AgentMemoryPage,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(MOORAGE_MEMORY_WS_METHODS.moorageMemorySetLimit, {
    payload: AgentMemorySetLimitInput,
    success: AgentMemorySetLimitResult,
    error: Schema.Union([AgentMemoryControlError, EnvironmentAuthorizationError]),
  }),
] as const;
