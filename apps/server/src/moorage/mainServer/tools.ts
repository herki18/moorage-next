import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { ReadyAnswer, ReadyQuestion } from "./moveCheck.ts";
import { AskingAgent, MainServerAnswer } from "./Served.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

const MainServerTool = Tool.make("moorage_main_server", {
  description: "Answers a linked Moorage Next server for the agents it runs.",
  parameters: Schema.Struct({
    operation: Id,
    /** The same one means the same request: what it saves is saved once. */
    requestId: Id,
    from: AskingAgent,
    input: Schema.Unknown,
  }),
  success: MainServerAnswer,
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Ask the main server")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

const ReadyTool = Tool.make("moorage_main_server_ready", {
  description: "Says what this Moorage Next server lacks to become the main server.",
  parameters: ReadyQuestion,
  success: ReadyAnswer,
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Ask whether it can be the main server")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

/** The entrance for linked servers. No agent and no other client is offered them or may use them. */
export const MainServerToolkit = Toolkit.make(MainServerTool, ReadyTool);
