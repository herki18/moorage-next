import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { mainServerMovingMessage, MoorageProductSlug } from "./moorageProducts.ts";
import { MoorageWorkActor } from "./moorageWork.ts";

export const MOORAGE_SKILLS_WS_METHODS = {
  moorageSkillsList: "moorage.skills.list",
  moorageSkillsSubscribe: "moorage.skills.subscribe",
  moorageSkillsGet: "moorage.skills.get",
  moorageSkillsRevision: "moorage.skills.revision",
  moorageSkillsFile: "moorage.skills.file",
  moorageSkillsCreate: "moorage.skills.create",
  moorageSkillsPublish: "moorage.skills.publish",
  moorageSkillsEndTrial: "moorage.skills.endTrial",
  moorageSkillsSetBinding: "moorage.skills.setBinding",
  moorageSkillsResetBinding: "moorage.skills.resetBinding",
  moorageSkillsSetScope: "moorage.skills.setScope",
  moorageSkillsSetReplacesOwn: "moorage.skills.setReplacesOwn",
  moorageSkillsRetire: "moorage.skills.retire",
  moorageSkillsUnretire: "moorage.skills.unretire",
  moorageSkillsProposalsList: "moorage.skills.proposalsList",
  moorageSkillsProposalGet: "moorage.skills.proposalGet",
  moorageSkillsProposalApprove: "moorage.skills.proposalApprove",
  moorageSkillsProposalReject: "moorage.skills.proposalReject",
  moorageSkillsResolve: "moorage.skills.resolve",
  moorageSkillsForThread: "moorage.skills.forThread",
  moorageSkillsLinkRead: "moorage.skills.linkRead",
  moorageSkillsLinkAdd: "moorage.skills.linkAdd",
  moorageSkillsLocalList: "moorage.skills.localList",
  moorageSkillsLocalRead: "moorage.skills.localRead",
  moorageSkillsLocalAdd: "moorage.skills.localAdd",
  moorageSkillsLinkCheck: "moorage.skills.linkCheck",
} as const;

export const MOORAGE_SKILL_NAME_MAX_LENGTH = 64;
export const MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const MOORAGE_SKILL_MAX_FILES = 250;
export const MOORAGE_SKILL_MAX_FILE_BYTES = 1024 * 1024;
/** All of a skill's text is sent when a person opens it, also to a phone. */
export const MOORAGE_SKILL_MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
export const MOORAGE_SKILL_RECOMMENDED_MAX_LINES = 500;
export const MOORAGE_SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const Time = NonNegativeInt;
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Note = TrimmedString.check(Schema.isMaxLength(2048));
const Description = TrimmedString.check(Schema.isMaxLength(MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH));
const FilePath = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const ProposalId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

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

/** Content that is not text, such as a picture. It is read apart from the skill, by its digest. */
export const MoorageSkillBinary = Schema.Struct({ digest: Digest, bytes: NonNegativeInt });
export type MoorageSkillBinary = typeof MoorageSkillBinary.Type;

const BinaryData = Schema.Uint8ArrayFromBase64;

export const MoorageSkillFile = Schema.Struct({
  path: FilePath,
  /** Empty for a file that is not text, which is also all an older app sees of one. */
  text: Schema.String,
  executable: Schema.Boolean,
  binary: Schema.optionalKey(MoorageSkillBinary),
});
export type MoorageSkillFile = typeof MoorageSkillFile.Type;

/** A file whose content is not on the server yet, and may be text. */
export const MoorageSkillFileData = Schema.Struct({
  path: FilePath,
  data: BinaryData,
  executable: Schema.Boolean,
});
export type MoorageSkillFileData = typeof MoorageSkillFileData.Type;

export const MoorageSkillFileInput = Schema.Union([MoorageSkillFile, MoorageSkillFileData]);
export type MoorageSkillFileInput = typeof MoorageSkillFileInput.Type;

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
  Schema.Struct({
    path: FilePath,
    data: BinaryData,
    executable: Schema.optionalKey(Schema.Boolean),
  }),
  /** Content the server has already, from another version, path or suggestion. */
  Schema.Struct({
    path: FilePath,
    binary: MoorageSkillBinary,
    executable: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type MoorageSkillFileChange = typeof MoorageSkillFileChange.Type;

export const MoorageSkillNotice = Schema.Struct({
  code: Schema.Literals([
    "frontmatter-colon-scalar",
    "frontmatter-fx-header",
    "frontmatter-allowed-tools",
    /** Characters a person does not see, and a model reads. */
    "hidden-characters",
    /** Commands that run by themselves: `hooks` in the frontmatter, or an inline command. */
    "runs-commands",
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
  /** Never used twice for one skill, also after a reset: send it back with a change. */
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
  /** What the person said when they approved it; missing without words and from an older server. */
  reviewNote: Schema.optionalKey(Note),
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

/** Where a skill was added from, and which of its versions this server has. */
export const MoorageSkillSource = Schema.Struct({
  /** `github.com/owner/name`. */
  repository: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  /** The skill's folder in it; empty for the top. */
  path: Schema.String.check(Schema.isMaxLength(512)),
  /** The branch or tag it follows. */
  ref: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  commit: Commit,
  /** The revision that commit became here. A later one is a change of this server's own. */
  takenRev: PositiveInt,
});
export type MoorageSkillSource = typeof MoorageSkillSource.Type;

export const MoorageSkillProposalStatus = Schema.Literals([
  "pending",
  "approved",
  "rejected",
  "withdrawn",
]);
export type MoorageSkillProposalStatus = typeof MoorageSkillProposalStatus.Type;

/** What a proposal changes, against the version it was made from, that can run by itself. */
export const MoorageSkillProposalWarning = Schema.Literals([
  "scripts",
  "executable",
  "allowed-tools",
  "runs-commands",
  "hidden-characters",
]);
export type MoorageSkillProposalWarning = typeof MoorageSkillProposalWarning.Type;

export const MoorageSkillProposal = Schema.Struct({
  id: ProposalId,
  skillName: MoorageSkillName,
  isNew: Schema.Boolean,
  baseRevision: Schema.NullOr(PositiveInt),
  /** The skill's own scope now; for a new skill, where it would go. */
  scope: MoorageSkillScope,
  description: Description,
  note: Note,
  digest: Digest,
  notices: Schema.Array(MoorageSkillNotice),
  warnings: Schema.Array(MoorageSkillProposalWarning),
  actor: MoorageWorkActor,
  /** A newer version from where the skill was added, which a person asked for. */
  fromSource: Schema.NullOr(
    Schema.Struct({
      commit: Commit,
      /** The skill was also changed here since it was taken, and approving replaces that. */
      changedHere: Schema.Boolean,
    }),
  ),
  status: MoorageSkillProposalStatus,
  createdAt: Time,
  resolvedAt: Schema.NullOr(Time),
  resolvedBy: Schema.NullOr(MoorageWorkActor),
  resolutionNote: Note,
  publishedRev: Schema.NullOr(PositiveInt),
});
export type MoorageSkillProposal = typeof MoorageSkillProposal.Type;

/** A proposal with its files, read when a person opens it. Decided ones no longer have any. */
export const MoorageSkillProposalDetail = Schema.Struct({
  proposal: MoorageSkillProposal,
  files: Schema.Array(MoorageSkillFile),
  /** The files of `baseRevision`; empty for a new skill. */
  baseFiles: Schema.Array(MoorageSkillFile),
});
export type MoorageSkillProposalDetail = typeof MoorageSkillProposalDetail.Type;

/** The newest versions are only for one Project for now. */
export const MoorageSkillTrial = Schema.Struct({
  project: MoorageProductSlug,
  /** What every other place without a version of its own stays at. */
  rev: PositiveInt,
});
export type MoorageSkillTrial = typeof MoorageSkillTrial.Type;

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
  source: Schema.NullOr(MoorageSkillSource),
  /** Missing from an older server, which also ignores `onlyFor` and `movePinned` of a publish. */
  trial: Schema.optionalKey(Schema.NullOr(MoorageSkillTrial)),
  /**
   * Where a thread gets this skill, its agent does not see one of its own with the same name.
   * Missing from an older server.
   */
  replacesOwn: Schema.optionalKey(Schema.Boolean),
});
export type MoorageSkillSummary = typeof MoorageSkillSummary.Type;

export const MoorageSkillDetail = Schema.Struct({
  skill: MoorageSkillSummary,
  revisions: Schema.Array(MoorageSkillRevisionSummary),
  headFiles: Schema.Array(MoorageSkillFile),
  /** Those still waiting. */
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
  replacesOwn: Schema.optionalKey(Schema.Boolean),
});
export type MoorageResolvedSkill = typeof MoorageResolvedSkill.Type;

/** A pin on a skill that is retired since. */
export const MoorageBrokenSkillPin = Schema.Struct({
  name: MoorageSkillName,
  target: MoorageSkillBindingTarget,
  pinnedRev: PositiveInt,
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

export const MoorageSkillFileContentInput = Schema.Struct({ digest: Digest });
export type MoorageSkillFileContentInput = typeof MoorageSkillFileContentInput.Type;

export const MoorageSkillFileContent = Schema.Struct({ data: BinaryData });
export type MoorageSkillFileContent = typeof MoorageSkillFileContent.Type;

export const MoorageSkillCreateInput = Schema.Struct({
  name: MoorageSkillName,
  scope: MoorageSkillScope,
  files: Schema.Array(MoorageSkillFileInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MOORAGE_SKILL_MAX_FILES),
  ),
  note: Schema.optionalKey(Note),
  initialMode: Schema.optionalKey(MoorageSkillActivationMode),
  replacesOwn: Schema.optionalKey(Schema.Boolean),
});
export type MoorageSkillCreateInput = typeof MoorageSkillCreateInput.Type;

export const MoorageSkillPublishInput = Schema.Struct({
  name: MoorageSkillName,
  /** The `headRev` the change was made from. */
  expectedHeadRev: PositiveInt,
  changes: Schema.Array(MoorageSkillFileChange).check(
    Schema.isMinLength(1),
    // Every file of one version removed and every file of another added.
    Schema.isMaxLength(2 * MOORAGE_SKILL_MAX_FILES),
  ),
  note: Schema.optionalKey(Note),
  /** Only this Project gets it for now. Without it, a trial that is under way goes on. */
  onlyFor: Schema.optionalKey(MoorageProductSlug),
  /** Also takes the places fixed to `expectedHeadRev` to the newest version, in the same step. */
  movePinned: Schema.optionalKey(Schema.Boolean),
});
export type MoorageSkillPublishInput = typeof MoorageSkillPublishInput.Type;

export const MoorageSkillPublishResult = Schema.Struct({
  skill: MoorageSkillSummary,
  /** As the server keeps them now. */
  files: Schema.Array(MoorageSkillFile),
  changed: Schema.Boolean,
});
export type MoorageSkillPublishResult = typeof MoorageSkillPublishResult.Type;

export const MoorageSkillSetBindingInput = Schema.Struct({
  name: MoorageSkillName,
  target: MoorageSkillBindingTarget,
  mode: MoorageSkillActivationMode,
  pinnedRev: Schema.NullOr(PositiveInt),
  /** The binding's `revision`; null for a target that had none. */
  expectedRevision: Schema.NullOr(PositiveInt),
});
export type MoorageSkillSetBindingInput = typeof MoorageSkillSetBindingInput.Type;

export const MoorageSkillResetBindingInput = Schema.Struct({
  name: MoorageSkillName,
  target: MoorageSkillBindingTarget,
  expectedRevision: PositiveInt,
});
export type MoorageSkillResetBindingInput = typeof MoorageSkillResetBindingInput.Type;

export const MoorageSkillSetScopeInput = Schema.Struct({
  name: MoorageSkillName,
  scope: MoorageSkillScope,
  expectedRevision: PositiveInt,
  /**
   * Also removes the bindings above the new scope, in the same step. The skill then stays on for the
   * whole new scope, in the mode and at the pin it had.
   */
  resetBlocking: Schema.optionalKey(Schema.Boolean),
});
export type MoorageSkillSetScopeInput = typeof MoorageSkillSetScopeInput.Type;

export const MoorageSkillSetReplacesOwnInput = Schema.Struct({
  name: MoorageSkillName,
  replacesOwn: Schema.Boolean,
  expectedRevision: PositiveInt,
});
export type MoorageSkillSetReplacesOwnInput = typeof MoorageSkillSetReplacesOwnInput.Type;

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

export const MoorageSkillProposalGetInput = Schema.Struct({ proposalId: ProposalId });
export type MoorageSkillProposalGetInput = typeof MoorageSkillProposalGetInput.Type;

export const MoorageSkillProposalDecisionInput = Schema.Struct({
  proposalId: ProposalId,
  note: Schema.optionalKey(Note),
});
export type MoorageSkillProposalDecisionInput = typeof MoorageSkillProposalDecisionInput.Type;

export const MoorageSkillProposalApproveResult = Schema.Struct({
  proposal: MoorageSkillProposal,
  skill: MoorageSkillSummary,
});
export type MoorageSkillProposalApproveResult = typeof MoorageSkillProposalApproveResult.Type;

export const MoorageSkillResolveInput = Schema.Struct({
  project: MoorageProductSlug,
});
export type MoorageSkillResolveInput = typeof MoorageSkillResolveInput.Type;

export const MoorageSkillsForThreadInput = Schema.Struct({
  /** The thread, or for a draft the project it would start in. */
  threadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
});
export type MoorageSkillsForThreadInput = typeof MoorageSkillsForThreadInput.Type;

/** The managed skills a thread's next turn gets from the server that runs it. */
export const MoorageThreadSkills = Schema.Struct({
  /** False where the server has none to give: it keeps no skills and holds no copy. */
  kept: Schema.Boolean,
  /** The Moorage Projects its folders belong to; empty where none matches, and then no skills. */
  projects: Schema.Array(MoorageProductSlug),
  setDigest: Schema.NullOr(Digest),
  skills: Schema.Array(MoorageResolvedSkill),
  /** What its last turn worked with; null before one did. */
  given: Schema.NullOr(Schema.Array(Schema.Struct({ name: MoorageSkillName, rev: PositiveInt }))),
  /** Set where the skills came from another computer: its name, and when it last confirmed them. */
  copy: Schema.NullOr(Schema.Struct({ from: Schema.String, confirmedAt: Time })),
});
export type MoorageThreadSkills = typeof MoorageThreadSkills.Type;

export const MoorageSkillLink = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));

/** A skill found behind a link, before anything is added. */
export const MoorageSkillLinkEntry = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(512)),
  name: Schema.String,
  description: Schema.String,
  files: Schema.Array(MoorageSkillFile),
  notices: Schema.Array(MoorageSkillNotice),
  /** Files a skill can't hold, which are left out: hidden by a leading dot, or links. */
  leftOut: Schema.Array(Schema.String),
  /** Why it can't be added; null when it can. */
  problem: Schema.NullOr(Schema.Literals(["name-taken", "invalid", "too-large"])),
  /** The rule it breaks, for `invalid`. */
  detail: Schema.NullOr(Schema.String),
});
export type MoorageSkillLinkEntry = typeof MoorageSkillLinkEntry.Type;

export const MoorageSkillLinkContent = Schema.Struct({
  repository: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString,
  commit: Commit,
  skills: Schema.Array(MoorageSkillLinkEntry),
});
export type MoorageSkillLinkContent = typeof MoorageSkillLinkContent.Type;

export const MoorageSkillLinkReadInput = Schema.Struct({ link: MoorageSkillLink });
export type MoorageSkillLinkReadInput = typeof MoorageSkillLinkReadInput.Type;

export const MoorageSkillLinkAddInput = Schema.Struct({
  link: MoorageSkillLink,
  /** The commit that was shown, so nothing else is added. */
  commit: Commit,
  paths: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  scope: MoorageSkillScope,
  initialMode: Schema.optionalKey(MoorageSkillActivationMode),
});
export type MoorageSkillLinkAddInput = typeof MoorageSkillLinkAddInput.Type;

export const MoorageSkillLinkAddResult = Schema.Struct({
  skills: Schema.Array(MoorageSkillSummary),
});
export type MoorageSkillLinkAddResult = typeof MoorageSkillLinkAddResult.Type;

export const MoorageSkillLinkCheckInput = Schema.Struct({ name: MoorageSkillName });
export type MoorageSkillLinkCheckInput = typeof MoorageSkillLinkCheckInput.Type;

export const MoorageSkillLinkCheckResult = Schema.Struct({
  /** Null when this server has the newest version. */
  proposal: Schema.NullOr(MoorageSkillProposal),
});
export type MoorageSkillLinkCheckResult = typeof MoorageSkillLinkCheckResult.Type;

/** A folder on the server that holds a skill agents have by themselves. */
export const MoorageLocalSkillPlace = Schema.Struct({
  /** With `~` for the home folder. */
  path: Schema.String,
  /** The repository's name in the app; null for a person's own folder. */
  repository: Schema.NullOr(Schema.String),
  /** The Project that repository belongs to. */
  project: Schema.NullOr(MoorageProductSlug),
});
export type MoorageLocalSkillPlace = typeof MoorageLocalSkillPlace.Type;

export const MoorageLocalSkill = Schema.Struct({
  /** The path of its first place, which names it. */
  path: Schema.String,
  /** Everywhere the skill is, also with some of its files missing: each agent has its own folder. */
  places: Schema.Array(MoorageLocalSkillPlace).check(Schema.isMinLength(1)),
  name: Schema.String,
  description: Schema.String,
  digest: Digest,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  hasScripts: Schema.Boolean,
  notices: Schema.Array(MoorageSkillNotice),
  leftOut: Schema.Array(Schema.String),
  /** `kept`: the very same skill is here already. */
  problem: Schema.NullOr(Schema.Literals(["kept", "name-taken", "invalid", "too-large"])),
  detail: Schema.NullOr(Schema.String),
});
export type MoorageLocalSkill = typeof MoorageLocalSkill.Type;

export const MoorageLocalSkillsList = Schema.Struct({
  skills: Schema.Array(MoorageLocalSkill),
});
export type MoorageLocalSkillsList = typeof MoorageLocalSkillsList.Type;

/** `digest` is the one that was shown, so nothing else is read or added. */
const LocalSkillShown = { path: Schema.String.check(Schema.isMaxLength(4096)), digest: Digest };

export const MoorageLocalSkillReadInput = Schema.Struct(LocalSkillShown);
export type MoorageLocalSkillReadInput = typeof MoorageLocalSkillReadInput.Type;

export const MoorageLocalSkillContent = Schema.Struct({ files: Schema.Array(MoorageSkillFile) });
export type MoorageLocalSkillContent = typeof MoorageLocalSkillContent.Type;

export const MoorageLocalSkillsAddInput = Schema.Struct({
  skills: Schema.Array(Schema.Struct({ ...LocalSkillShown, scope: MoorageSkillScope })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
  initialMode: Schema.optionalKey(MoorageSkillActivationMode),
  replacesOwn: Schema.optionalKey(Schema.Boolean),
});
export type MoorageLocalSkillsAddInput = typeof MoorageLocalSkillsAddInput.Type;

export class MoorageLocalSkillChangedError extends Schema.TaggedError<MoorageLocalSkillChangedError>()(
  "MoorageLocalSkillChangedError",
  { path: Schema.String },
) {
  override get message(): string {
    return `The skill in '${this.path}' is gone or changed since it was shown.`;
  }
}

export class MoorageSkillLinkError extends Schema.TaggedError<MoorageSkillLinkError>()(
  "MoorageSkillLinkError",
  {
    reason: Schema.Literals([
      /** Not a link to a repository on GitHub. */
      "not-github",
      /** No such repository, branch, folder or commit, or a private one. */
      "not-found",
      /** A commit that is not the newest of a branch or tag: GitHub also shows those of strangers' copies. */
      "not-on-a-branch",
      "no-skill",
      "too-large",
      "rate-limited",
      "unreachable",
      /** The skill was not added from a link. */
      "no-source",
    ]),
  },
) {
  override get message(): string {
    return `The link could not be used (${this.reason}).`;
  }
}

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
  /** A file where another path needs a folder. */
  "path-conflict",
  "duplicate-path",
  "frontmatter-missing",
  "frontmatter-invalid",
  "frontmatter-name-mismatch",
  "frontmatter-forbidden-yaml",
  "description-missing",
  "description-too-long",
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
      /** The proposal is the version in use, word for word. */
      "nothing-changed",
      "too-many-proposals",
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

export class MoorageSkillUnavailableError extends Schema.TaggedError<MoorageSkillUnavailableError>()(
  "MoorageSkillUnavailableError",
  {
    operation: Schema.Literals(["open", "elsewhere", "query"]),
    /** Set while the lists move: what the computer they go to is called. Older servers omit it. */
    movingTo: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    if (this.movingTo !== undefined) return mainServerMovingMessage(this.movingTo);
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

const linkError = Schema.Union([MoorageSkillLinkError, MoorageSkillChangeError]);
const localError = Schema.Union([MoorageLocalSkillChangedError, MoorageSkillChangeError]);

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
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsFile, {
    payload: MoorageSkillFileContentInput,
    success: MoorageSkillFileContent,
    error: Schema.Union([
      MoorageSkillInvalidBundleError,
      MoorageSkillUnavailableError,
      EnvironmentAuthorizationError,
    ]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsCreate, {
    payload: MoorageSkillCreateInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsPublish, {
    payload: MoorageSkillPublishInput,
    success: MoorageSkillPublishResult,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsEndTrial, {
    payload: MoorageSkillLifecycleInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsSetBinding, {
    payload: MoorageSkillSetBindingInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsResetBinding, {
    payload: MoorageSkillResetBindingInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsSetScope, {
    payload: MoorageSkillSetScopeInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsSetReplacesOwn, {
    payload: MoorageSkillSetReplacesOwnInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsRetire, {
    payload: MoorageSkillLifecycleInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsUnretire, {
    payload: MoorageSkillLifecycleInput,
    success: MoorageSkillSummary,
    error: MoorageSkillChangeError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsProposalsList, {
    payload: MoorageSkillProposalsListInput,
    success: MoorageSkillProposalsList,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsProposalGet, {
    payload: MoorageSkillProposalGetInput,
    success: MoorageSkillProposalDetail,
    error: Schema.Union([
      MoorageSkillProposalNotFoundError,
      MoorageSkillUnavailableError,
      EnvironmentAuthorizationError,
    ]),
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
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsForThread, {
    payload: MoorageSkillsForThreadInput,
    success: MoorageThreadSkills,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsLinkRead, {
    payload: MoorageSkillLinkReadInput,
    success: MoorageSkillLinkContent,
    error: linkError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsLinkAdd, {
    payload: MoorageSkillLinkAddInput,
    success: MoorageSkillLinkAddResult,
    error: linkError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsLinkCheck, {
    payload: MoorageSkillLinkCheckInput,
    success: MoorageSkillLinkCheckResult,
    error: linkError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsLocalList, {
    payload: Schema.Struct({}),
    success: MoorageLocalSkillsList,
    error: Schema.Union([MoorageSkillUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsLocalRead, {
    payload: MoorageLocalSkillReadInput,
    success: MoorageLocalSkillContent,
    error: localError,
  }),
  Rpc.make(MOORAGE_SKILLS_WS_METHODS.moorageSkillsLocalAdd, {
    payload: MoorageLocalSkillsAddInput,
    success: MoorageSkillLinkAddResult,
    error: localError,
  }),
] as const;
