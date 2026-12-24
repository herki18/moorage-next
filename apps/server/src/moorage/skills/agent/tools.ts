import { PositiveInt, TrimmedNonEmptyString, TrimmedString } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_SKILL_MAX_FILES,
  MoorageSkillActivationMode,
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

const offeredWith = (capability: "skills" | "skills-propose") => (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope === undefined || (scope.thread !== undefined && scope.capabilities.has(capability));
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
  description: Schema.String,
  /** Set where the thread has an older version than the newest. */
  newer: Schema.optionalKey(Schema.String),
  /** Null when the copy could not be written; the files can still be read one by one. */
  folder: Schema.NullOr(Schema.String),
  files: Schema.Array(Schema.Struct({ path: Schema.String, executable: Schema.Boolean })),
  skillMd: Schema.String,
  /** What to do when the skill is wrong or misses something. */
  note: Schema.String,
});

const SkillReadFile = Schema.Struct({
  name: MoorageSkillName,
  rev: PositiveInt,
  path: Schema.String,
  executable: Schema.Boolean,
  text: Schema.String,
});

const ChangePath = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Executable = Schema.optionalKey(Schema.Boolean);

const SkillChange = Schema.Union([
  Schema.Struct({ path: ChangePath, text: Schema.String, executable: Executable }),
  Schema.Struct({ path: ChangePath, delete: Schema.Literal(true) }),
  Schema.Struct({
    path: ChangePath,
    replace: Schema.Struct({
      old: Schema.String.check(Schema.isMinLength(1)),
      new: Schema.String,
    }),
    executable: Executable,
  }),
  Schema.Struct({
    path: ChangePath,
    copyOf: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)).annotate({
      description: "A file in this thread's folder: pictures, or text too long to write out.",
    }),
    executable: Executable,
  }),
]);

/** With or without the `moorage:` that messages and skill lists put before it. */
const SkillNameInput = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

const ListTool = Tool.make("skill_list", {
  description:
    "List the Moorage skills this thread has. all: true adds the ones its Project could use but has off.",
  parameters: Schema.Struct({
    query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    all: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    projects: Schema.Array(Schema.String),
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
  .annotate(McpSchema.EnabledWhen, offeredWith("skills"));

const ReadTool = Tool.make("skill_read", {
  description:
    "Read a Moorage skill: its SKILL.md, file list, and `folder`, a read-only copy on disk to run its scripts from. path reads one file, rev another version.",
  parameters: Schema.Struct({
    name: SkillNameInput,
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
  .annotate(McpSchema.EnabledWhen, offeredWith("skills"));

const ProposeTool = Tool.make("skill_propose", {
  description:
    "Suggest a change to a Moorage skill, or a new one; a person approves it first. Never edit a skill's files on disk instead. To change one, send as baseRevision the rev you read. A new one needs a SKILL.md with name and description in its frontmatter and goes to this Project; set scope only when the person asks for another, shared meaning everywhere. Suggesting again replaces your last one for that skill; withdraw: true takes it back.",
  parameters: Schema.Struct({
    name: SkillNameInput,
    baseRevision: Schema.optionalKey(PositiveInt),
    scope: Schema.optionalKey(MoorageSkillScope),
    changes: Schema.optionalKey(
      Schema.Array(SkillChange).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(MOORAGE_SKILL_MAX_FILES),
      ),
    ),
    note: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(2048))),
    withdraw: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["pending", "withdrawn"]),
    proposalId: Schema.String,
    skillName: MoorageSkillName,
    scope: MoorageSkillScope,
    message: Schema.String,
  }),
  failure: SkillToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Suggest a Skill Change")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWith("skills-propose"));

const DecideTool = Tool.make("skill_decide", {
  description:
    "Publish or reject a suggestion this thread made, once the person says so in this chat. First show them what it changes and ask. A yes to something else, or from before the suggestion, does not count.",
  parameters: Schema.Struct({
    proposalId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    decision: Schema.Literals(["publish", "reject"]),
    words: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)).annotate({
      description: "The person's own whole sentence, copied exactly from their message.",
    }),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["published", "rejected"]),
    skillName: MoorageSkillName,
    /** The version it became; null for a rejected one. */
    rev: Schema.NullOr(PositiveInt),
    message: Schema.String,
  }),
  failure: SkillToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Publish or Reject a Skill Suggestion")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWith("skills-propose"));

/**
 * Turning skills on, moving and retiring them is for people: no tool here does it. `skill_decide`
 * passes on what a person wrote, which the server looks up itself.
 */
export const MoorageSkillsToolkit = Toolkit.make(ListTool, ReadTool, ProposeTool, DecideTool);
