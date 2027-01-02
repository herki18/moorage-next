import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_INSTRUCTIONS_MAX_BYTES,
  MoorageInstructionsNotFoundError,
  MoorageInstructionsOwner,
  MoorageInstructionsReason,
  MoorageInstructionsSuggestionGoneError,
  MoorageInstructionsTooLongError,
} from "@t3tools/contracts/moorageInstructions";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { offeredWith } from "../../offeredTools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

/** What an agent is told instead of an error when there is nothing to change. */
export class InstructionsNotOfThreadError extends Schema.TaggedError<InstructionsNotOfThreadError>()(
  "InstructionsNotOfThreadError",
  { slug: Schema.String },
) {
  override get message(): string {
    return `${this.slug} is no Product or Project of this thread. Read its own with instructions_read.`;
  }
}

export class InstructionsOutdatedError extends Schema.TaggedError<InstructionsOutdatedError>()(
  "InstructionsOutdatedError",
  { version: NonNegativeInt },
) {
  override get message(): string {
    return `They changed since you read them and are at version ${this.version} now. Call instructions_read again and suggest from that text.`;
  }
}

const InstructionsToolFailure = Schema.Union([
  InstructionsOutdatedError,
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  InstructionsNotOfThreadError,
  MoorageInstructionsNotFoundError,
  MoorageInstructionsSuggestionGoneError,
  MoorageInstructionsTooLongError,
  MoorageProductsUnavailableError,
]);

const ReadTool = Tool.make("instructions_read", {
  description:
    "Read the instructions people wrote for agents on this thread's Product and Project, with the version a suggestion needs.",
  success: Schema.Struct({
    instructions: Schema.Array(
      Schema.Struct({
        ...MoorageInstructionsOwner.fields,
        name: Schema.String,
        version: NonNegativeInt,
        text: Schema.String,
      }),
    ),
    note: Schema.optionalKey(Schema.String),
  }),
  failure: InstructionsToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Read instructions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWith("work"));

const SuggestTool = Tool.make("instructions_suggest", {
  description:
    "Suggest new instructions for every later thread of this thread's Product or Project. Nothing changes until a person approves it. A new suggestion replaces your earlier one.",
  parameters: Schema.Struct({
    ...MoorageInstructionsOwner.fields,
    version: NonNegativeInt.annotate({
      description: "The version instructions_read gave.",
    }),
    text: Schema.String.check(Schema.isMaxLength(100_000)).annotate({
      description: `The whole new text, with everything that stays. At most ${MOORAGE_INSTRUCTIONS_MAX_BYTES} bytes. Never a secret.`,
    }),
    reason: MoorageInstructionsReason.annotate({
      description: "Why, in a sentence or two for the person who decides.",
    }),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: InstructionsToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Suggest instructions")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWith("work"));

const DecideTool = Tool.make("instructions_decide", {
  description:
    "Approve or reject the instructions this thread suggested, once the person says so in this chat. First show them what would change and ask. A yes to something else, or from before the suggestion, does not count.",
  parameters: Schema.Struct({
    ...MoorageInstructionsOwner.fields,
    decision: Schema.Literals(["approve", "reject"]),
    words: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)).annotate({
      description: "The person's own whole sentence, copied exactly from their message.",
    }),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: InstructionsToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Approve or reject suggested instructions")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWith("work"));

export const InstructionsToolkit = Toolkit.make(ReadTool, SuggestTool, DecideTool);
