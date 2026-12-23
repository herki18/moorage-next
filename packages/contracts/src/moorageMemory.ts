import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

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
