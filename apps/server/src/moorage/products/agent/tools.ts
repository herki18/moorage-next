import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  MoorageProductChangedError,
  MoorageProductNotFoundError,
  MoorageProductRejectedError,
  MoorageProductSlug,
  MoorageProductsUnavailableError,
} from "@t3tools/contracts/moorageProducts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as CheckoutSetup from "../CheckoutSetup.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ServerEnvironment.ServerEnvironment,
  ProjectService.ProjectService,
  ProjectCloneTracker.ProjectCloneTracker,
  CheckoutSetup.CheckoutSetup,
  ServerSettings.ServerSettingsService,
  VcsStatusBroadcaster.VcsStatusBroadcaster,
  Path.Path,
  SecureRandom.SecureRandom,
];

const currentScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
};

/** Offered to a thread on the server that keeps Projects, which keeps Work by the same rule. */
const offeredWhereProjectsAreKept = (): boolean => {
  const scope = currentScope();
  return scope === undefined || (scope.thread !== undefined && scope.capabilities.has("work"));
};

/** Also to a linked environment, whose server that keeps Projects asks it for their code. */
const offeredToLinks = (): boolean =>
  offeredWhereProjectsAreKept() || currentScope()?.client?.linked === true;

const ToolFailure = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  MoorageProductNotFoundError,
  MoorageProductChangedError,
  MoorageProductRejectedError,
  MoorageProductsUnavailableError,
]);

const ProjectParameter = {
  project: MoorageProductSlug.annotate({ description: "The Project's slug, from `work_list`." }),
};

const Folder = Schema.Struct({ projectId: ProjectId, workspaceRoot: Schema.String });

const Computer = Schema.Struct({
  environmentId: EnvironmentId,
  name: Schema.String,
  /** The computer this server runs on. */
  here: Schema.optionalKey(Schema.Literal(true)),
  /** Why its checkouts could not be read. */
  unread: Schema.optionalKey(Schema.String),
  checkouts: Schema.Array(Schema.Struct({ ...Folder.fields, title: Schema.String })),
  /** The checkout new threads in the Project start in there. */
  default: Schema.NullOr(Folder),
  /** The person chose no default there. */
  noDefault: Schema.optionalKey(Schema.Literal(true)),
  /** Checkouts the person took off the Project; their folders stay. */
  forgotten: Schema.optionalKey(Schema.Array(ProjectId)),
});

const CheckoutsTool = Tool.make("project_checkouts", {
  description:
    "Where a Project's code is: each computer (this one and linked environments) with its checkouts of the Project and its default, the one new threads there start in.",
  parameters: Schema.Struct(ProjectParameter),
  success: Schema.Struct({
    name: Schema.String,
    repository: Schema.String,
    branch: Schema.String,
    computers: Schema.Array(Computer),
  }),
  failure: ToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Read a Project's checkouts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereProjectsAreKept);

/** What a linked environment is given to clone, since only the server that keeps Projects knows. */
export const ProjectCode = Schema.Struct({
  name: Schema.String,
  repository: Schema.String,
  branch: Schema.String,
  setup: Schema.String,
});

const GetCodeTool = Tool.make("project_get_code", {
  description:
    "Put a Project's code on a computer as Get the code does: clone its repository and branch into that computer's code folder, with its setup for new worktrees, and make it the computer's default if it has none. A computer that already has a checkout gets none.",
  parameters: Schema.Struct({
    ...ProjectParameter,
    environmentId: Schema.optionalKey(
      EnvironmentId.annotate({
        description: "A linked environment from `project_checkouts`. Omit for this computer.",
      }),
    ),
    code: Schema.optionalKey(
      ProjectCode.annotate({
        description: "Sent by the server that keeps Projects to a linked environment. Omit it.",
      }),
    ),
  }),
  success: Schema.Struct({
    environmentId: EnvironmentId,
    ...Folder.fields,
    /** False when the computer already had this checkout. */
    cloned: Schema.Boolean,
    state: Schema.Literals(["ready", "cloning", "failed"]),
    error: Schema.optionalKey(Schema.String),
    /** Whether it is now the computer's default for the Project. */
    default: Schema.Boolean,
  }),
  failure: ToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get a Project's code")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, offeredToLinks);

export const ProjectCheckoutToolkit = Toolkit.make(CheckoutsTool, GetCodeTool);
