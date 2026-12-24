import { PositiveInt, TrimmedNonEmptyString, TrimmedString } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH,
  MOORAGE_SKILL_MAX_FILES,
  MoorageSkillActivationMode,
  MoorageSkillFileChange,
  MoorageSkillInvalidBundleError,
  MoorageSkillName,
  MoorageSkillNameTakenError,
  MoorageSkillNotFoundError,
  MoorageSkillProposalNotFoundError,
  MoorageSkillRetiredError,
  MoorageSkillRevisionConflictError,
  MoorageSkillScope,
  MoorageSkillScopeViolationError,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

/** Offered only to a thread on the server that keeps Skills: its session holds `skills`. */
const offeredWhereSkillsAreKept = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope === undefined || (scope.thread !== undefined && scope.capabilities.has("skills"));
};

const SkillToolFailure = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  MoorageSkillNotFoundError,
  MoorageSkillProposalNotFoundError,
  MoorageSkillNameTakenError,
  MoorageSkillRevisionConflictError,
  MoorageSkillInvalidBundleError,
  MoorageSkillScopeViolationError,
  MoorageSkillRetiredError,
  MoorageSkillUnavailableError,
]);

const SkillListEntry = Schema.Struct({
  name: MoorageSkillName,
  scope: MoorageSkillScope,
  mode: MoorageSkillActivationMode,
  effectiveRev: Schema.NullOr(PositiveInt),
  headRev: PositiveInt,
  stalePin: Schema.Boolean,
  hasScripts: Schema.Boolean,
  description: Schema.String,
});

const SkillReadBundle = Schema.Struct({
  name: MoorageSkillName,
  rev: PositiveInt,
  digest: Schema.String,
  description: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, executable: Schema.Boolean })),
  skillMd: Schema.String,
});

const SkillReadFile = Schema.Struct({
  name: MoorageSkillName,
  rev: PositiveInt,
  digest: Schema.String,
  path: Schema.String,
  executable: Schema.Boolean,
  text: Schema.String,
});

const SkillProposePending = Schema.Struct({
  status: Schema.Literal("pending"),
  proposalId: Schema.String,
  skillName: MoorageSkillName,
  hasScripts: Schema.Boolean,
  touchesAllowedTools: Schema.Boolean,
  message: Schema.String,
});

const SkillProposePublished = Schema.Struct({
  status: Schema.Literal("published"),
  skillName: MoorageSkillName,
  rev: PositiveInt,
  digest: Schema.String,
  message: Schema.String,
});

const ListTool = Tool.make("skill_list", {
  description:
    "List active Moorage skills for this Project, or set all: true for all non-retired skills visible to it. Filter with query.",
  parameters: Schema.Struct({
    query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    all: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    project: Schema.NullOr(Schema.String),
    product: Schema.NullOr(Schema.String),
    skills: Schema.Array(SkillListEntry),
  }),
  failure: SkillToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List Skills")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereSkillsAreKept);

const ReadTool = Tool.make("skill_read", {
  description:
    "Read a Moorage skill at its effective revision (or explicit rev). Omit path for SKILL.md and file list; pass path to read a bundled reference or script.",
  parameters: Schema.Struct({
    name: MoorageSkillName,
    rev: Schema.optionalKey(PositiveInt),
    path: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  }),
  success: Schema.Union([SkillReadBundle, SkillReadFile]),
  failure: SkillToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Read a Skill")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereSkillsAreKept);

const ProposeTool = Tool.make("skill_propose", {
  description:
    "Propose a new Moorage skill (omit baseRevision) or edits against headRev (set baseRevision). Proposals wait for human review; bindings, scope moves, and retiring are human-only.",
  parameters: Schema.Struct({
    name: MoorageSkillName,
    baseRevision: Schema.optionalKey(PositiveInt),
    scope: Schema.optionalKey(MoorageSkillScope),
    changes: Schema.Array(MoorageSkillFileChange).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MOORAGE_SKILL_MAX_FILES),
    ),
    description: Schema.optionalKey(
      TrimmedString.check(Schema.isMaxLength(MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH)),
    ),
    note: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(2048))),
  }),
  success: Schema.Union([SkillProposePending, SkillProposePublished]),
  failure: SkillToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Propose a Skill Change")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereSkillsAreKept);

/** Bindings, scope changes, and retiring stay strictly human-only: no tool here does them. */
export const MoorageSkillsToolkit = Toolkit.make(ListTool, ReadTool, ProposeTool);
