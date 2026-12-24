import { ProductInstructions } from "@t3tools/provider-core/server/moorageInstructions";
import * as Schema from "effect/Schema";

// Apart from instructionCopy.ts: the server's descriptor names the kinds, and that file's services
// need the descriptor.

export const INSTRUCTIONS_COPY = "instructions";

/** By repository key: what a thread in it gets. A repository that is not in it gets nothing. */
const CopyJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(ProductInstructions)),
);
export const encodeInstructionsCopy = Schema.encodeEffect(CopyJson);
export const decodeInstructionsCopy = Schema.decodeEffect(CopyJson);
