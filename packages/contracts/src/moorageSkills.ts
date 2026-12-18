import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { MoorageProductSlug } from "./moorageProducts.ts";
import { MoorageWorkActor } from "./moorageWork.ts";

export const MOORAGE_SKILLS_WS_METHODS = {
  moorageSkillsList: "moorage.skills.list",
  moorageSkillsSubscribe: "moorage.skills.subscribe",
  moorageSkillsGet: "moorage.skills.get",
  moorageSkillsRevision: "moorage.skills.revision",
  moorageSkillsCreate: "moorage.skills.create",
  moorageSkillsPublish: "moorage.skills.publish",
  moorageSkillsSetBinding: "moorage.skills.setBinding",
  moorageSkillsResetBinding: "moorage.skills.resetBinding",
  moorageSkillsSetScope: "moorage.skills.setScope",
  moorageSkillsRetire: "moorage.skills.retire",
  moorageSkillsUnretire: "moorage.skills.unretire",
  moorageSkillsProposalsList: "moorage.skills.proposalsList",
  moorageSkillsProposalApprove: "moorage.skills.proposalApprove",
  moorageSkillsProposalReject: "moorage.skills.proposalReject",
  moorageSkillsResolve: "moorage.skills.resolve",
} as const;

export const MOORAGE_SKILL_NAME_MAX_LENGTH = 64;
export const MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const MOORAGE_SKILL_MAX_FILES = 64;
export const MOORAGE_SKILL_MAX_FILE_BYTES = 256 * 1024;
export const MOORAGE_SKILL_MAX_BUNDLE_BYTES = 1024 * 1024;
export const MOORAGE_SKILL_RECOMMENDED_MAX_LINES = 500;
export const MOORAGE_SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const Time = NonNegativeInt;
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Note = TrimmedString.check(Schema.isMaxLength(2048));
const Description = TrimmedString.check(Schema.isMaxLength(MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH));
const FilePath = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const ProposalId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const MoorageSkillName = Schema.String.check(
  Schema.isMaxLength(MOORAGE_SKILL_NAME_MAX_LENGTH),
  Schema.isPattern(MOORAGE_SKILL_NAME_PATTERN),
);
export type MoorageSkillName = typeof MoorageSkillName.Type;

/** Ownership tier: who owns and edits a skill. */
export const MoorageSkillScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("shared") }),
  Schema.Struct({ kind: Schema.Literal("product"), slug: MoorageProductSlug }),
  Schema.Struct({ kind: Schema.Literal("project"), slug: MoorageProductSlug }),
]);
export type MoorageSkillScope = typeof MoorageSkillScope.Type;

/** Binding target: where a skill is attached and resolved. */
export const MoorageSkillBindingTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("everywhere") }),
  Schema.Struct({ kind: Schema.Literal("product"), slug: MoorageProductSlug }),
  Schema.Struct({ kind: Schema.Literal("project"), slug: MoorageProductSlug }),
]);
export type MoorageSkillBindingTarget = typeof MoorageSkillBindingTarget.Type;

export const MoorageSkillActivationMode = Schema.Literals(["listed", "on_request", "off"]);
export type MoorageSkillActivationMode = typeof MoorageSkillActivationMode.Type;

export const MoorageSkillFile = Schema.Struct({
  path: FilePath,
  text: Schema.String,
  executable: Schema.Boolean,
});
export type MoorageSkillFile = typeof MoorageSkillFile.Type;

export const MoorageSkillFileChange = Schema.Union([
  Schema.Struct({
    path: FilePath,
    text: Schema.String,
    executable: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    path: FilePath,
    delete: Schema.Literal(true),
  }),
  Schema.Struct({
    path: FilePath,
    replace: Schema.Struct({
      old: Schema.String.check(Schema.isMinLength(1)),
      new: Schema.String,
    }),
    executable: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type MoorageSkillFileChange = typeof MoorageSkillFileChange.Type;

export const MoorageSkillNotice = Schema.Struct({
  code: Schema.Literals([
    "frontmatter-colon-scalar",
    "frontmatter-fx-header",
    "frontmatter-allowed-tools",
    "skill-md-long",
    "script-not-executable",
  ]),
  severity: Schema.Literals(["warning", "info"]),
  path: FilePath,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
});
export type MoorageSkillNotice = typeof MoorageSkillNotice.Type;

export const MoorageSkillBinding = Schema.Struct({
  target: MoorageSkillBindingTarget,
  mode: MoorageSkillActivationMode,
  pinnedRev: Schema.NullOr(PositiveInt),
  revision: PositiveInt,
  updatedAt: Time,
});
export type MoorageSkillBinding = typeof MoorageSkillBinding.Type;

export const MoorageSkillRevisionSummary = Schema.Struct({
  rev: PositiveInt,
  digest: Digest,
  description: Description,
  fileCount: PositiveInt,
  totalBytes: NonNegativeInt,
  hasScripts: Schema.Boolean,
  actor: MoorageWorkActor,
  note: Note,
  createdAt: Time,
  reviewedAt: Schema.NullOr(Time),
  reviewedBy: Schema.NullOr(MoorageWorkActor),
});
export type MoorageSkillRevisionSummary = typeof MoorageSkillRevisionSummary.Type;

export const MoorageSkillRevisionDetail = Schema.Struct({
  name: MoorageSkillName,
  rev: PositiveInt,
  digest: Digest,
  description: Description,
  files: Schema.Array(MoorageSkillFile),
  notices: Schema.Array(MoorageSkillNotice),
  actor: MoorageWorkActor,
  note: Note,
  createdAt: Time,
});
export type MoorageSkillRevisionDetail = typeof MoorageSkillRevisionDetail.Type;

export const MoorageSkillProposalStatus = Schema.Literals([
  "pending",
  "approved",
  "rejected",
  "withdrawn",
]);
export type MoorageSkillProposalStatus = typeof MoorageSkillProposalStatus.Type;

export const MoorageSkillProposal = Schema.Struct({
  id: ProposalId,
  skillName: MoorageSkillName,
  isNew: Schema.Boolean,
  baseRevision: Schema.NullOr(PositiveInt),
  scope: MoorageSkillScope,
  description: Description,
  note: Note,
  digest: Digest,
  files: Schema.Array(MoorageSkillFile),
  notices: Schema.Array(MoorageSkillNotice),
  hasScripts: Schema.Boolean,
  touchesAllowedTools: Schema.Boolean,
  actor: MoorageWorkActor,
  status: MoorageSkillProposalStatus,
  createdAt: Time,
  resolvedAt: Schema.NullOr(Time),
  resolvedBy: Schema.NullOr(MoorageWorkActor),
  resolutionNote: Note,
  publishedRev: Schema.NullOr(PositiveInt),
});
export type MoorageSkillProposal = typeof MoorageSkillProposal.Type;

export const MoorageSkillSummary = Schema.Struct({
  name: MoorageSkillName,
  description: Description,
  scope: MoorageSkillScope,
  headRev: PositiveInt,
  headDigest: Digest,
  revision: PositiveInt,
  fileCount: PositiveInt,
  totalBytes: NonNegativeInt,
  hasScripts: Schema.Boolean,
  retiredAt: Schema.NullOr(Time),
  createdAt: Time,
  updatedAt: Time,
  bindings: Schema.Array(MoorageSkillBinding),
  pendingProposalCount: NonNegativeInt,
  notices: Schema.Array(MoorageSkillNotice),
});
export type MoorageSkillSummary = typeof MoorageSkillSummary.Type;

export const MoorageSkillDetail = Schema.Struct({
  skill: MoorageSkillSummary,
  revisions: Schema.Array(MoorageSkillRevisionSummary),
  headFiles: Schema.Array(MoorageSkillFile),
  proposals: Schema.Array(MoorageSkillProposal),
});
export type MoorageSkillDetail = typeof MoorageSkillDetail.Type;

export const MoorageSkillsList = Schema.Struct({
  revision: NonNegativeInt,
  skills: Schema.Array(MoorageSkillSummary),
  pendingProposals: NonNegativeInt,
});
export type MoorageSkillsList = typeof MoorageSkillsList.Type;

export const MoorageSkillsChange = Schema.Struct({
  revision: NonNegativeInt,
});
export type MoorageSkillsChange = typeof MoorageSkillsChange.Type;

export const MoorageResolvedSkill = Schema.Struct({
  name: MoorageSkillName,
  description: Description,
  scope: MoorageSkillScope,
  mode: Schema.Literals(["listed", "on_request"]),
  effectiveRev: PositiveInt,
  headRev: PositiveInt,
  stalePin: Schema.Boolean,
  digest: Digest,
  hasScripts: Schema.Boolean,
  sourceTarget: MoorageSkillBindingTarget,
});
export type MoorageResolvedSkill = typeof MoorageResolvedSkill.Type;

export const MoorageBrokenSkillPin = Schema.Struct({
  name: MoorageSkillName,
  target: MoorageSkillBindingTarget,
  pinnedRev: PositiveInt,
  reason: Schema.Literals(["retired", "missing-revision"]),
});
export type MoorageBrokenSkillPin = typeof MoorageBrokenSkillPin.Type;

export const MoorageResolvedSkillSet = Schema.Struct({
  project: MoorageProductSlug,
  product: Schema.NullOr(MoorageProductSlug),
  setDigest: Digest,
  skills: Schema.Array(MoorageResolvedSkill),
  brokenPins: Schema.Array(MoorageBrokenSkillPin),
});
export type MoorageResolvedSkillSet = typeof MoorageResolvedSkillSet.Type;

export const MoorageSkillsListInput = Schema.Struct({
  scope: Schema.optionalKey(MoorageSkillScope),
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(200))),
  includeRetired: Schema.optionalKey(Schema.Boolean),
});
export type MoorageSkillsListInput = typeof MoorageSkillsListInput.Type;

export const MoorageSkillGetInput = Schema.Struct({
  name: MoorageSkillName,
});
export type MoorageSkillGetInput = typeof MoorageSkillGetInput.Type;

export const MoorageSkillRevisionInput = Schema.Struct({
  name: MoorageSkillName,
  rev: PositiveInt,
});
export type MoorageSkillRevisionInput = typeof MoorageSkillRevisionInput.Type;

export const MoorageSkillCreateInput = Schema.Struct({
  name: MoorageSkillName,
  scope: MoorageSkillScope,
  files: Schema.Array(MoorageSkillFile).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MOORAGE_SKILL_MAX_FILES),
  ),
  description: Schema.optionalKey(Description),
  note: Schema.optionalKey(Note),
  initialMode: Schema.optionalKey(MoorageSkillActivationMode),
});
export type MoorageSkillCreateInput = typeof MoorageSkillCreateInput.Type;

export const MoorageSkillPublishInput = Schema.Struct({
  name: MoorageSkillName,
  expectedRevision: PositiveInt,
  changes: Schema.Array(MoorageSkillFileChange).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MOORAGE_SKILL_MAX_FILES),
  ),
  description: Schema.optionalKey(Description),
  note: Schema.optionalKey(Note),
});
export type MoorageSkillPublishInput = typeof MoorageSkillPublishInput.Type;

export const MoorageSkillPublishResult = Schema.Struct({
  detail: MoorageSkillDetail,
  changed: Schema.Boolean,
});
export type MoorageSkillPublishResult = typeof MoorageSkillPublishResult.Type;

export const MoorageSkillSetBindingInput = Schema.Struct({
  name: MoorageSkillName,
  target: MoorageSkillBindingTarget,
  mode: MoorageSkillActivationMode,
  pinnedRev: Schema.NullOr(PositiveInt),
  expectedRevision: Schema.optionalKey(PositiveInt),
});
export type MoorageSkillSetBindingInput = typeof MoorageSkillSetBindingInput.Type;

export const MoorageSkillResetBindingInput = Schema.Struct({
  name: MoorageSkillName,
  target: MoorageSkillBindingTarget,
  expectedRevision: Schema.optionalKey(PositiveInt),
});
export type MoorageSkillResetBindingInput = typeof MoorageSkillResetBindingInput.Type;

export const MoorageSkillSetScopeInput = Schema.Struct({
  name: MoorageSkillName,
  scope: MoorageSkillScope,
  expectedRevision: PositiveInt,
});
export type MoorageSkillSetScopeInput = typeof MoorageSkillSetScopeInput.Type;

export const MoorageSkillLifecycleInput = Schema.Struct({
  name: MoorageSkillName,
  expectedRevision: PositiveInt,
});
export type MoorageSkillLifecycleInput = typeof MoorageSkillLifecycleInput.Type;

export const MoorageSkillProposalsListInput = Schema.Struct({
  name: Schema.optionalKey(MoorageSkillName),
  status: Schema.optionalKey(MoorageSkillProposalStatus),
});
export type MoorageSkillProposalsListInput = typeof MoorageSkillProposalsListInput.Type;

export const MoorageSkillProposalsList = Schema.Struct({
  proposals: Schema.Array(MoorageSkillProposal),
});
export type MoorageSkillProposalsList = typeof MoorageSkillProposalsList.Type;

export const MoorageSkillProposalDecisionInput = Schema.Struct({
  proposalId: ProposalId,
  note: Schema.optionalKey(Note),
});
export type MoorageSkillProposalDecisionInput = typeof MoorageSkillProposalDecisionInput.Type;

export const MoorageSkillProposalApproveResult = Schema.Struct({
  proposal: MoorageSkillProposal,
  detail: MoorageSkillDetail,
});
export type MoorageSkillProposalApproveResult = typeof MoorageSkillProposalApproveResult.Type;

export const MoorageSkillResolveInput = Schema.Struct({
  project: MoorageProductSlug,
});
export type MoorageSkillResolveInput = typeof MoorageSkillResolveInput.Type;

export class MoorageSkillNotFoundError extends Schema.TaggedError<MoorageSkillNotFoundError>()(
  "MoorageSkillNotFoundError",
  { skillName: Schema.String },
) {
  override get message(): string {
    return `No skill is named '${this.skillName}'.`;
  }
}

export class MoorageSkillProposalNotFoundError extends Schema.TaggedError<MoorageSkillProposalNotFoundError>()(
  "MoorageSkillProposalNotFoundError",
  { proposalId: ProposalId },
) {
  override get message(): string {
    return `No skill proposal has id '${this.proposalId}'.`;
  }
}

export class MoorageSkillNameTakenError extends Schema.TaggedError<MoorageSkillNameTakenError>()(
  "MoorageSkillNameTakenError",
  { skillName: MoorageSkillName },
) {
  override get message(): string {
    return `A skill named '${this.skillName}' already exists.`;
  }
}

export class MoorageSkillRevisionConflictError extends Schema.TaggedError<MoorageSkillRevisionConflictError>()(
  "MoorageSkillRevisionConflictError",
  {
    skillName: MoorageSkillName,
    expectedRevision: PositiveInt,
    actualRevision: PositiveInt,
  },
) {
  override get message(): string {
    return `'${this.skillName}' changed to revision ${this.actualRevision} while editing revision ${this.expectedRevision}.`;
  }
}

export const MoorageSkillInvalidBundleReason = Schema.Literals([
  "missing-skill-md",
  "cannot-delete-skill-md",
  "too-many-files",
  "file-too-large",
  "bundle-too-large",
  "binary-content",
  "invalid-path",
  "duplicate-path",
  "executable-outside-scripts",
  "frontmatter-missing",
  "frontmatter-invalid",
  "frontmatter-name-mismatch",
  "frontmatter-forbidden-yaml",
  "frontmatter-allowed-tools-forbidden",
  "description-missing",
  "replace-not-found",
  "replace-ambiguous",
  "file-not-found",
]);
export type MoorageSkillInvalidBundleReason = typeof MoorageSkillInvalidBundleReason.Type;

export class MoorageSkillInvalidBundleError extends Schema.TaggedError<MoorageSkillInvalidBundleError>()(
  "MoorageSkillInvalidBundleError",
  {
    path: Schema.String,
    reason: MoorageSkillInvalidBundleReason,
  },
) {
  override get message(): string {
    return `Invalid skill bundle at '${this.path}' (${this.reason}).`;
  }
}

export class MoorageSkillScopeViolationError extends Schema.TaggedError<MoorageSkillScopeViolationError>()(
  "MoorageSkillScopeViolationError",
  {
    skillName: MoorageSkillName,
    reason: Schema.Literals([
      "target-above-scope",
      "bindings-above-new-scope",
      "product-missing",
      "project-missing",
      "agent-not-allowed",
      "proposal-not-pending",
      "revision-missing",
    ]),
    blockingTargets: Schema.optionalKey(Schema.Array(MoorageSkillBindingTarget)),
  },
) {
  override get message(): string {
    return `Skill scope or lifecycle rule violated for '${this.skillName}' (${this.reason}).`;
  }
}

export class MoorageSkillRetiredError extends Schema.TaggedError<MoorageSkillRetiredError>()(
  "MoorageSkillRetiredError",
  { skillName: MoorageSkillName },
) {
  override get message(): string {
    return `Skill '${this.skillName}' is retired. Unretire it before making changes.`;
  }
}

export class MoorageSkillNeedsApprovalError extends Schema.TaggedError<MoorageSkillNeedsApprovalError>()(
  "MoorageSkillNeedsApprovalError",
  {
    skillName: MoorageSkillName,
    proposalId: ProposalId,
    reason: Schema.Literals([
      "default-proposal",
      "shared-or-product-scope",
      "touches-scripts",
      "touches-allowed-tools",
      "new-skill",
    ]),
  },
) {
  override get message(): string {
    return `Skill change for '${this.skillName}' was saved as pending proposal '${this.proposalId}' (${this.reason}).`;
  }
}

export class MoorageSkillUnavailableError extends Schema.TaggedError<MoorageSkillUnavailableError>()(
  "MoorageSkillUnavailableError",
  { operation: Schema.Literals(["open", "elsewhere", "query"]) },
) {
  override get message(): string {
    if (this.operation === "elsewhere") {
      return "Skills live on the server that keeps Products.";
    }
    return "Skills storage is not available right now.";
  }
}

export const MoorageSkillChangeError = Schema.Union([
  MoorageSkillNotFoundError,
  MoorageSkillProposalNotFoundError,
  MoorageSkillNameTakenError,
  MoorageSkillRevisionConflictError,
  MoorageSkillInvalidBundleError,
  MoorageSkillScopeViolationError,
  MoorageSkillRetiredError,
  MoorageSkillUnavailableError,
  EnvironmentAuthorizationError,
]);

export const MoorageSkillsRpcs = [
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsList, {
    payload: MoorageSkillsListInput,
    success: MoorageSkillsList,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsSubscribe, {
    payload: Schema.Struct({}),
    success: MoorageSkillsChange,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
    stream: true,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsGet, {
    payload: MoorageSkillGetInput,
    success: MoorageSkillDetail,
    error: Schema.Union([
      MoorageSkillNotFoundError,
      MoorageSkillUnavailableError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsRevision, {
    payload: MoorageSkillRevisionInput,
    success: MoorageSkillRevisionDetail,
    error: Schema.Union([
      MoorageSkillNotFoundError,
      MoorageSkillScopeViolationError,
      MoorageSkillUnavailableError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsCreate, {
    payload: MoorageSkillCreateInput,
    success: MoorageSkillDetail,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsPublish, {
    payload: MoorageSkillPublishInput,
    success: MoorageSkillPublishResult,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsSetBinding, {
    payload: MoorageSkillSetBindingInput,
    success: MoorageSkillDetail,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsResetBinding, {
    payload: MoorageSkillResetBindingInput,
    success: MoorageSkillDetail,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsSetScope, {
    payload: MoorageSkillSetScopeInput,
    success: MoorageSkillDetail,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsRetire, {
    payload: MoorageSkillLifecycleInput,
    success: MoorageSkillDetail,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsUnretire, {
    payload: MoorageSkillLifecycleInput,
    success: MoorageSkillDetail,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsProposalsList, {
    payload: MoorageSkillProposalsListInput,
    success: MoorageSkillProposalsList,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsProposalApprove, {
    payload: MoorageSkillProposalDecisionInput,
    success: MoorageSkillProposalApproveResult,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsProposalReject, {
    payload: MoorageSkillProposalDecisionInput,
    success: MoorageSkillProposal,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsResolve, {
    payload: MoorageSkillResolveInput,
    success: MoorageResolvedSkillSet,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
  }),
] as const;

export function skillCreateOrPublishTouchesScripts(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const record = input as {
    readonly files?: ReadonlyArray<{ readonly path?: unknown; readonly executable?: unknown }>;
    readonly changes?: ReadonlyArray<{ readonly path?: unknown; readonly executable?: unknown }>;
  };
  const entries = record.files ?? record.changes;
  if (!Array.isArray(entries)) return false;
  return entries.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry.executable === true ||
        (typeof entry.path === "string" && entry.path.startsWith("scripts/"))),
  );
}
