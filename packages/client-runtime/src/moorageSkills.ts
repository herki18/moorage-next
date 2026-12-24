import {
  type MoorageSkillActivationMode,
  type MoorageSkillBinary,
  type MoorageSkillBinding,
  type MoorageSkillBindingTarget,
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  MoorageSkillInvalidBundleError,
  type MoorageSkillInvalidBundleReason,
  MoorageSkillLinkError,
  MoorageSkillNameTakenError,
  type MoorageSkillNotice,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  MoorageSkillProposalNotFoundError,
  type MoorageSkillProposalWarning,
  MoorageSkillRetiredError,
  MoorageSkillRevisionConflictError,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSource,
  type MoorageSkillSummary,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { readSkillFrontmatter } from "@t3tools/shared/moorageSkillBundle";
import * as Schema from "effect/Schema";
import { msg, part, plural, type M as MessageResolver, type Msg } from "gt-i18n";

import { errorDisplayMessage } from "./errors/translatable.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import type { ProductEntry, ProjectEntry, WorkScope } from "./moorageSampleWork.ts";

export interface SkillInheritanceDecision {
  readonly mode: MoorageSkillActivationMode | null;
  readonly pinnedRev: number | null;
  /** The version agents get there while it is on. */
  readonly rev: number;
  readonly inheritedFrom: MoorageSkillBindingTarget | null;
  readonly explicitBinding: MoorageSkillBinding | null;
  readonly stalePin: boolean;
  readonly brokenPin: boolean;
}

function sameSkillTarget(
  left: MoorageSkillBindingTarget,
  right: MoorageSkillBindingTarget,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "everywhere" || right.kind === "everywhere") return true;
  return left.slug === right.slug;
}

function findSkillBinding(
  bindings: ReadonlyArray<MoorageSkillBinding>,
  target: MoorageSkillBindingTarget,
): MoorageSkillBinding | null {
  return bindings.find((binding) => sameSkillTarget(binding.target, target)) ?? null;
}

/** What "Newest version" means in a place: during a trial only its Project has the newest one. */
export const newestSkillRevAt = (
  { headRev, trial }: MoorageSkillSummary,
  target: MoorageSkillBindingTarget,
): number =>
  !trial || (target.kind === "project" && target.slug === trial.project) ? headRev : trial.rev;

/** The place that `target` follows without a setting of its own; null where the skill is at its top. */
export const skillPlaceAbove = (
  { scope }: Pick<MoorageSkillSummary, "scope">,
  target: MoorageSkillBindingTarget,
  parentProductSlug: string | null,
): MoorageSkillBindingTarget | null =>
  target.kind === "project" && scope.kind !== "project" && parentProductSlug !== null
    ? { kind: "product", slug: parentProductSlug }
    : target.kind === "product" && scope.kind === "shared"
      ? { kind: "everywhere" }
      : null;

/**
 * Computes the effective setting for a skill at a given tier (Everywhere, Product, or Project),
 * distinguishing explicit bindings from inherited ones so the UI can render "from X" + "Reset".
 */
export function resolveSkillInheritanceAt(input: {
  readonly skill: MoorageSkillSummary;
  readonly target: MoorageSkillBindingTarget;
  readonly parentProductSlug?: string | null;
}): SkillInheritanceDecision {
  const { skill, target, parentProductSlug } = input;
  const everywhere = findSkillBinding(skill.bindings, { kind: "everywhere" });
  const product =
    target.kind === "product"
      ? findSkillBinding(skill.bindings, target)
      : target.kind === "project" && parentProductSlug
        ? findSkillBinding(skill.bindings, { kind: "product", slug: parentProductSlug })
        : null;
  const project = target.kind === "project" ? findSkillBinding(skill.bindings, target) : null;

  const explicitBinding =
    target.kind === "everywhere" ? everywhere : target.kind === "product" ? product : project;

  const winner =
    target.kind === "everywhere"
      ? everywhere
      : target.kind === "product"
        ? (product ?? everywhere)
        : (project ?? product ?? everywhere);

  if (!winner) {
    return {
      mode: null,
      pinnedRev: null,
      rev: newestSkillRevAt(skill, target),
      inheritedFrom: null,
      explicitBinding: null,
      stalePin: false,
      brokenPin: false,
    };
  }

  const brokenPin = skill.retiredAt !== null && winner.pinnedRev !== null;
  const stalePin =
    skill.retiredAt === null && winner.pinnedRev !== null && winner.pinnedRev !== skill.headRev;

  return {
    mode: skill.retiredAt !== null ? "off" : winner.mode,
    pinnedRev: winner.pinnedRev,
    rev: winner.pinnedRev ?? newestSkillRevAt(skill, target),
    inheritedFrom: explicitBinding ? null : winner.target,
    explicitBinding,
    stalePin,
    brokenPin,
  };
}

export function skillHasStaleOrBrokenPin(skill: MoorageSkillSummary): {
  readonly stale: boolean;
  readonly broken: boolean;
} {
  let stale = false;
  let broken = false;
  for (const binding of skill.bindings) {
    if (binding.pinnedRev === null) continue;
    if (skill.retiredAt !== null) {
      broken = true;
    } else if (binding.pinnedRev !== skill.headRev) {
      stale = true;
    }
  }
  return { stale, broken };
}

export function skillScopeMatchesContext(input: {
  readonly skill: Pick<MoorageSkillSummary, "scope">;
  readonly productSlug: string | null;
  readonly projectSlug: string | null;
  readonly productProjectSlugs?: ReadonlySet<string> | undefined;
}): boolean {
  const { skill, productSlug, projectSlug, productProjectSlugs } = input;
  if (projectSlug !== null) {
    if (skill.scope.kind === "project") return skill.scope.slug === projectSlug;
    if (skill.scope.kind === "product") {
      return productSlug !== null && skill.scope.slug === productSlug;
    }
    return true;
  }
  if (productSlug !== null) {
    if (skill.scope.kind === "product") return skill.scope.slug === productSlug;
    if (skill.scope.kind === "project") {
      return productProjectSlugs?.has(skill.scope.slug) ?? false;
    }
    return true;
  }
  return true;
}

const YAML_VALUE_NEEDS_QUOTES = /^[^\p{L}\p{N}]|[\r\n]|:(?:\s|$)|\s#|^\s|\s$/u;

/** Plain where YAML reads the same text back, else quoted: JSON's quoting is YAML's too. */
function yamlValue(value: string): string {
  if (YAML_VALUE_NEEDS_QUOTES.test(value)) return JSON.stringify(value);
  const read = readSkillFrontmatter(`---\nvalue: ${value}\n---\n`);
  return read.problem === null && read.fields.value === value ? value : JSON.stringify(value);
}

function withFrontmatterValue(skillMd: string, key: string, value: string): string {
  const entry = `${key}: ${yamlValue(value)}`;
  const block = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?=\r?\n|$)/.exec(skillMd);
  if (block === null) return `---\n${entry}\n---\n\n${skillMd}`;
  const newline = skillMd.includes("\r\n") ? "\r\n" : "\n";
  const lines = block[1] === undefined ? [] : block[1].split(/\r?\n/);
  const keyLine = new RegExp(`^(["']?)${key}\\1[ \\t]*:`);
  const start = lines.findIndex((line) => keyLine.test(line));
  let end = start + 1;
  // A value over several lines goes on for as long as the lines are indented.
  for (let index = end; index < lines.length; index += 1) {
    if (/^[ \t]+\S/.test(lines[index]!)) end = index + 1;
    else if (lines[index]!.trim() !== "") break;
  }
  if (start === -1) lines.splice(key === "name" ? 0 : lines.length, 0, entry);
  else lines.splice(start, end - start, entry);
  return `---${newline}${lines.join(newline)}${newline}---${skillMd.slice(block[0].length)}`;
}

/** The same SKILL.md with another description in its frontmatter; everything else stays. */
export const withSkillDescription = (skillMd: string, description: string): string =>
  withFrontmatterValue(skillMd, "description", description);

export const withSkillHead = (
  skillMd: string,
  head: { readonly name: string; readonly description: string },
): string =>
  withSkillDescription(withFrontmatterValue(skillMd, "name", head.name), head.description);

/** What SKILL.md says of itself, empty where it says nothing; null when its frontmatter can't be read. */
export function skillMdHead(
  skillMd: string,
): { readonly name: string; readonly description: string } | null {
  const read = readSkillFrontmatter(skillMd);
  if (read.problem !== null) return null;
  const { name, description } = read.fields;
  return {
    name: typeof name === "string" ? name.trim() : "",
    description: typeof description === "string" ? description.trim() : "",
  };
}

export const buildStarterSkillMd = ({
  name,
  description,
}: {
  readonly name: string;
  readonly description: string;
}): string =>
  withSkillHead(
    `---\n---\n\n# ${name}\n\nDescribe when agents should use this skill and the steps to follow.\n`,
    { name, description },
  );

export interface SkillFileDiff {
  readonly path: string;
  /** "changed" with the same text on both sides when only `executable` differs. */
  readonly kind: "added" | "removed" | "changed";
  readonly before: string | null;
  readonly after: string | null;
  readonly executable: null | "added" | "removed";
  /** Set where one side is not text; that side's text is then empty. */
  readonly binary?: {
    readonly before: MoorageSkillBinary | null;
    readonly after: MoorageSkillBinary | null;
  };
}

/** The same content, whether it may be run or not. */
export const sameSkillContent = (
  left: Pick<MoorageSkillFile, "text" | "binary">,
  right: Pick<MoorageSkillFile, "text" | "binary">,
): boolean => left.text === right.text && left.binary?.digest === right.binary?.digest;

const binarySides = (was: MoorageSkillFile | undefined, is: MoorageSkillFile | undefined) =>
  was?.binary === undefined && is?.binary === undefined
    ? {}
    : { binary: { before: was?.binary ?? null, after: is?.binary ?? null } };

/** What differs between two versions of a skill's files, SKILL.md first. */
export function diffSkillFiles(
  before: ReadonlyArray<MoorageSkillFile>,
  after: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<SkillFileDiff> {
  const old = new Map(before.map((file) => [file.path, file]));
  const now = new Map(after.map((file) => [file.path, file]));
  const paths = [...new Set([...old.keys(), ...now.keys()])].sort(
    (left, right) =>
      Number(right === "SKILL.md") - Number(left === "SKILL.md") ||
      (left < right ? -1 : left > right ? 1 : 0),
  );
  return paths.flatMap((path): ReadonlyArray<SkillFileDiff> => {
    const was = old.get(path);
    const is = now.get(path);
    if (was === undefined && is === undefined) return [];
    if (is === undefined)
      return [
        {
          path,
          kind: "removed",
          before: was!.text,
          after: null,
          executable: null,
          ...binarySides(was, is),
        },
      ];
    if (was === undefined)
      return [
        {
          path,
          kind: "added",
          before: null,
          after: is.text,
          executable: is.executable ? "added" : null,
          ...binarySides(was, is),
        },
      ];
    if (sameSkillContent(was, is) && was.executable === is.executable) return [];
    return [
      {
        path,
        kind: "changed",
        before: was.text,
        after: is.text,
        executable: was.executable === is.executable ? null : is.executable ? "added" : "removed",
        ...binarySides(was, is),
      },
    ];
  });
}

/** The changes to publish that turn the files `before` into `after`. */
export function skillFileChanges(
  before: ReadonlyArray<MoorageSkillFile>,
  after: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<MoorageSkillFileChange> {
  const now = new Map(after.map((file) => [file.path, file]));
  return diffSkillFiles(before, after).map(({ path }) => {
    const file = now.get(path);
    if (file === undefined) return { path, delete: true };
    const { text, executable, binary } = file;
    return binary === undefined ? { path, text, executable } : { path, binary, executable };
  });
}

function placeName(
  place: { readonly kind: "product" | "project"; readonly slug: string },
  products: ReadonlyArray<ProductEntry>,
): string {
  const entries: ReadonlyArray<ProductEntry | ProjectEntry> =
    place.kind === "product" ? products : products.flatMap(({ projects }) => projects);
  return entries.find(({ slug }) => slug === place.slug)?.name ?? place.slug;
}

/** Who a skill belongs to. */
export const skillScopeLabel = (
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string =>
  scope.kind === "shared"
    ? resolve(msg({ context: "a skill that belongs to no one product" })`Shared`)
    : placeName(scope, products);

/** Where a skill is set to on, on request or off. */
export const skillTargetLabel = (
  target: MoorageSkillBindingTarget,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string =>
  target.kind === "everywhere"
    ? resolve(msg({ context: "a skill is on in every product and project" })`Everywhere`)
    : placeName(target, products);

const MODE_LABELS: Record<MoorageSkillActivationMode, string | Msg> = {
  listed: msg({ context: "a skill agents see" })`On`,
  on_request: msg({ context: "a skill agents use only when asked" })`On request`,
  off: msg({ context: "a skill agents do not get" })`Off`,
};
export const skillModeLabel = (mode: MoorageSkillActivationMode, resolve: MessageResolver) =>
  resolve(MODE_LABELS[mode]);

/** An agent is always called one: its account can have a name like a person's. */
export function skillActorLabel(
  actor: MoorageWorkActor | null | undefined,
  resolve: MessageResolver,
): string {
  if (!actor) return resolve(msg("Someone"));
  const name = actor.name?.trim() || null;
  if (actor.type === "person") return name ?? resolve(msg({ context: "who did it" })`A person`);
  const agent = name ?? actor.client?.trim();
  return agent
    ? resolve(msg`Agent ${{ agent }}`)
    : resolve(msg({ context: "who did it" })`An agent`);
}

const BUNDLE_PROBLEMS: Record<MoorageSkillInvalidBundleReason, string> = {
  "missing-skill-md": msg("A skill needs a SKILL.md."),
  "cannot-delete-skill-md": msg("SKILL.md can't be removed."),
  "too-many-files": msg("A skill can have at most 250 files."),
  "file-too-large": msg("A file can be at most 1 MB."),
  "bundle-too-large": msg("A skill can be at most 5 MB."),
  "binary-content": msg("Agents read this file, so it must be text."),
  "invalid-path": msg(
    "A file has a name that some computers do not accept, starts with a dot, or is a second SKILL.md.",
  ),
  "path-conflict": msg("A file has the name another file needs for its folder."),
  "duplicate-path": msg("Two files have the same name, apart from capitals."),
  "frontmatter-missing": msg("SKILL.md must start with a block between two --- lines."),
  "frontmatter-invalid": msg("The block at the top of SKILL.md is not valid YAML."),
  "frontmatter-name-mismatch": msg("The name in SKILL.md must be the skill's name."),
  "frontmatter-forbidden-yaml": msg(
    "The block at the top of SKILL.md can't use YAML anchors, tags or merges.",
  ),
  "description-missing": msg("SKILL.md needs a description."),
  "description-too-long": msg("The description can be at most 1,024 characters."),
  "replace-not-found": msg("The text to replace is not in the file."),
  "replace-ambiguous": msg("The text to replace is in the file more than once."),
  "file-not-found": msg("The skill has no such file."),
};

/** One broken rule, with the file it is about. */
export function skillBundleProblemText(
  problem: { readonly path: string; readonly reason: MoorageSkillInvalidBundleReason },
  resolve: MessageResolver,
): string {
  const text = resolve(BUNDLE_PROBLEMS[problem.reason]);
  return problem.path === "" || problem.path === "." || problem.path === "SKILL.md"
    ? text
    : `${problem.path}: ${text}`;
}

const SCOPE_PROBLEMS: Record<MoorageSkillScopeViolationError["reason"], string> = {
  "target-above-scope": msg("This skill can't be turned on outside the place it belongs to."),
  "bindings-above-new-scope": msg("The skill is still set in places outside its new one."),
  "product-missing": msg("That product does not exist any more."),
  "project-missing": msg("That project does not exist any more."),
  "agent-not-allowed": msg("Only a person can do this."),
  "proposal-not-pending": msg("This suggestion was already decided."),
  "revision-missing": msg("That version does not exist."),
  "nothing-changed": msg("This is already the current version."),
  "too-many-proposals": msg("Too many suggestions are waiting. Decide some of them first."),
};

const LINK_PROBLEMS: Record<MoorageSkillLinkError["reason"], string> = {
  "not-github": msg("This is not a link to a GitHub repository."),
  "not-found": msg("Nothing was found there. The repository may be private, or the link outdated."),
  "not-on-a-branch": msg(
    "That commit is not the newest of a branch or tag there, so it may come from someone else's copy. Use a link to a branch or tag.",
  ),
  "no-skill": msg("There is no skill at that link."),
  "too-large": msg("That repository is too large to read."),
  "rate-limited": msg("GitHub takes no more requests right now. Try again in an hour."),
  unreachable: msg("GitHub did not answer. Try again in a moment."),
  "no-source": msg("This skill was not added from a link."),
};

const isNotFound = Schema.is(MoorageSkillNotFoundError);
const isProposalNotFound = Schema.is(MoorageSkillProposalNotFoundError);
const isNameTaken = Schema.is(MoorageSkillNameTakenError);
const isConflict = Schema.is(MoorageSkillRevisionConflictError);
const isInvalidBundle = Schema.is(MoorageSkillInvalidBundleError);
const isScopeViolation = Schema.is(MoorageSkillScopeViolationError);
const isRetired = Schema.is(MoorageSkillRetiredError);
const isUnavailable = Schema.is(MoorageSkillUnavailableError);
const isLinkError = Schema.is(MoorageSkillLinkError);

export function skillErrorMessage(error: unknown, resolve: MessageResolver): string {
  if (isInvalidBundle(error)) return skillBundleProblemText(error, resolve);
  if (isScopeViolation(error)) return resolve(SCOPE_PROBLEMS[error.reason]);
  if (isLinkError(error)) return resolve(LINK_PROBLEMS[error.reason]);
  if (isConflict(error))
    return resolve(msg("It changed in the meantime. Look at it again, then repeat your change."));
  if (isNotFound(error)) return resolve(msg`There is no skill named ${{ name: error.skillName }}.`);
  if (isProposalNotFound(error)) return resolve(msg("This suggestion does not exist any more."));
  if (isNameTaken(error))
    return resolve(msg`There already is a skill named ${{ name: error.skillName }}.`);
  if (isRetired(error)) return resolve(msg("This skill is retired. Bring it back first."));
  if (isUnavailable(error))
    return error.operation === "elsewhere"
      ? resolve(msg("Skills are kept on another server."))
      : resolve(msg("The server can't read its skills right now."));
  return (
    errorDisplayMessage(error, resolve) ?? resolve(msg("That did not work. Try again in a moment."))
  );
}

const NOTICE_TEXTS: Record<MoorageSkillNotice["code"], string> = {
  "frontmatter-colon-scalar": msg(
    "A value at the top of SKILL.md has a colon in it. Put it in quotes, or some agents can't read it.",
  ),
  "frontmatter-fx-header": msg(
    "The top of SKILL.md has values over several lines, which some agents skip.",
  ),
  "frontmatter-allowed-tools": msg(
    "Lets Claude Code use the tools it lists without asking. Other agents ignore that.",
  ),
  "hidden-characters": msg("Has characters you can't see and an agent reads."),
  "runs-commands": msg("Runs commands by itself when an agent loads it."),
  "skill-md-long": msg(
    "SKILL.md is long. Agents follow it better with the details in references/.",
  ),
  "script-not-executable": msg(
    "This script is not executable, so agents must name its interpreter.",
  ),
};
export const skillNoticeText = (notice: MoorageSkillNotice, resolve: MessageResolver): string =>
  resolve(NOTICE_TEXTS[notice.code]);

const WARNING_TEXTS: Record<MoorageSkillProposalWarning, string> = {
  scripts: msg("Changes scripts that agents run."),
  executable: msg("Makes a file executable."),
  "allowed-tools": msg("Changes which tools Claude Code may use without asking."),
  "runs-commands": msg("Changes commands that run by themselves when an agent loads the skill."),
  "hidden-characters": msg("Has characters you can't see and an agent reads."),
};
export const skillWarningText = (
  warning: MoorageSkillProposalWarning,
  resolve: MessageResolver,
): string => resolve(WARNING_TEXTS[warning]);

/** What approving a new skill does at once: the server turns it on for the place it belongs to. */
export function skillNewPlaceText(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string {
  if (scope.kind === "shared")
    return resolve(msg("On for every product as soon as you approve it."));
  const name = placeName(scope, products);
  return scope.kind === "product"
    ? resolve(msg`On for all of ${{ product: name }} as soon as you approve it.`)
    : resolve(msg`On for ${{ project: name }} as soon as you approve it.`);
}

export interface SkillRisks {
  /** Web addresses the version it was made from does not name, each with the first file it is in. */
  readonly addresses: ReadonlyArray<{ readonly address: string; readonly path: string }>;
  /** New lines that download, install or run something from elsewhere. */
  readonly commands: ReadonlyArray<{ readonly line: string; readonly path: string }>;
}

const ADDRESS = /\bhttps?:\/\/[^\s<>"'`)\]}|\\]+/gi;
const FETCHES = [
  /\b(?:curl|wget|aria2c|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|DownloadString|DownloadFile|urlretrieve)\b/i,
  /(?:^|[\s;&|(`"'])(?:iwr|irm|iex|Invoke-Expression)\s/i,
  /\b(?:npx|bunx|uvx|pipx|dlx)\s+\S/i,
  /\b(?:npm|pnpm|yarn|bun|deno|vp|pip3?|uv|poetry|conda|mamba|gem|bundle|cargo|go|dotnet|composer|brew|apt|apt-get|dnf|yum|pacman|apk|snap|flatpak|winget|choco|scoop|port)(?:\s+-\S+)*\s+(?:install|i|add|get|-S\w*)(?:\s|$)/i,
  /\b(?:git\s+clone|docker\s+(?:run|pull)|podman\s+(?:run|pull)|chmod\s+\S*[+7]\S*)\s/i,
  /\|\s*(?:sudo\s+)?(?:ba|z|da|fi)?sh\b/i,
];
/** At most this many of each are listed. */
export const LISTED_SKILL_RISKS = 50;
const RISK_LINE_LENGTH = 240;
const cutRisk = (text: string) =>
  text.length > RISK_LINE_LENGTH ? `${text.slice(0, RISK_LINE_LENGTH)}…` : text;

const addressesIn = (text: string): ReadonlyArray<string> =>
  (text.match(ADDRESS) ?? []).map((address) => address.replace(/[.,;:!?*_]+$/, ""));

/**
 * What a person should read first in a suggestion. It only points at what is easy to find: nothing
 * found does not mean that the rest is safe, and no text may say so.
 */
export function newSkillRisks(
  before: ReadonlyArray<MoorageSkillFile>,
  after: ReadonlyArray<MoorageSkillFile>,
): SkillRisks {
  const knownAddresses = new Set(before.flatMap(({ text }) => addressesIn(text)));
  const knownLines = new Set(
    before.flatMap(({ text }) => text.split("\n").map((line) => line.trim())),
  );
  const addresses = new Map<string, string>();
  const commands = new Map<string, string>();
  for (const { path, text } of after) {
    for (const address of addressesIn(text))
      if (!knownAddresses.has(address) && !addresses.has(address)) addresses.set(address, path);
    for (const written of text.split("\n")) {
      const line = written.trim();
      if (line === "" || knownLines.has(line) || commands.has(line)) continue;
      if (FETCHES.some((pattern) => pattern.test(line))) commands.set(line, path);
    }
  }
  return {
    addresses: [...addresses]
      .slice(0, LISTED_SKILL_RISKS)
      .map(([address, path]) => ({ address: cutRisk(address), path })),
    commands: [...commands]
      .slice(0, LISTED_SKILL_RISKS)
      .map(([line, path]) => ({ line: cutRisk(line), path })),
  };
}

export const SKILL_REJECT_QUESTION = {
  title: msg("Reject this suggestion?"),
  detail: msg("The suggested text is then gone for good."),
  confirm: msg({ context: "a suggestion" })`Reject`,
};

/** The skill as a change just returned it, until the page has read that or something newer. */
export const newerSkill = (
  read: MoorageSkillSummary,
  saved: MoorageSkillSummary | null,
): MoorageSkillSummary =>
  saved !== null && saved.name === read.name && saved.revision > read.revision ? saved : read;

/**
 * Why a suggestion can't be approved any more, or null. `skill` is the one it names as it is now,
 * null when there is none.
 */
export function skillProposalBlock(
  proposal: Pick<MoorageSkillProposal, "isNew" | "baseRevision" | "status">,
  skill: Pick<MoorageSkillSummary, "headRev" | "retiredAt"> | null,
  resolve: MessageResolver,
): string | null {
  if (proposal.status !== "pending") return resolve(SCOPE_PROBLEMS["proposal-not-pending"]);
  if (proposal.isNew)
    return skill === null
      ? null
      : resolve(
          msg(
            "A skill with this name was added in the meantime. Ask the agent to suggest it again.",
          ),
        );
  if (skill === null) return null;
  if (skill.retiredAt !== null) return resolve(msg("This skill is retired. Bring it back first."));
  return skill.headRev === proposal.baseRevision
    ? null
    : resolve(
        msg`The skill has changed since: this was made from version ${{ base: proposal.baseRevision }}, and version ${{ current: skill.headRev }} is the newest now. Ask the agent to suggest it again.`,
      );
}

/** The GitHub page of the exact files that were taken, and its short name. */
export function skillSourceLink(source: MoorageSkillSource): {
  readonly label: string;
  readonly url: string;
} {
  const path = source.path.split("/").filter(Boolean);
  const folder = path.length === 0 ? "" : `/${path.map(encodeURIComponent).join("/")}`;
  return {
    label: source.repository.replace(/^github\.com\//, ""),
    url: `https://${source.repository}/tree/${source.commit}${folder}`,
  };
}

/** The Projects whose agents can read the skill. */
export const projectsSeeingSkill = (
  { scope }: Pick<MoorageSkillSummary, "scope">,
  products: ReadonlyArray<ProductEntry>,
): ReadonlyArray<ProjectEntry> =>
  products.flatMap((product) =>
    product.projects.filter(
      (project) =>
        scope.kind === "shared" ||
        (scope.kind === "product" ? product.slug : project.slug) === scope.slug,
    ),
  );

function projectsByMode(skill: MoorageSkillSummary, products: ReadonlyArray<ProductEntry>) {
  const allowed = new Set(projectsSeeingSkill(skill, products));
  return products.flatMap((product) =>
    product.projects
      .filter((project) => allowed.has(project))
      .map((project) => {
        const { mode, pinnedRev } = resolveSkillInheritanceAt({
          skill,
          target: { kind: "project", slug: project.slug },
          parentProductSlug: product.slug,
        });
        return { project, mode: mode ?? "off", pinnedRev };
      }),
  );
}

/** The Projects whose agents get the skill. */
export function projectsWithSkill(
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
): ReadonlyArray<ProjectEntry> {
  return projectsByMode(skill, products)
    .filter(({ mode }) => mode !== "off")
    .map(({ project }) => project);
}

/** The Projects that would get the next version when it is published. */
export const projectsAtNewest = (
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
): ReadonlyArray<ProjectEntry> =>
  projectsByMode(skill, products)
    .filter(({ mode, pinnedRev }) => mode !== "off" && pinnedRev === null)
    .map(({ project }) => project);

export interface SkillStateOnPage {
  readonly mode: MoorageSkillActivationMode;
  /**
   * Where it is off for the page's Product or everywhere: the Projects in it that have it on. When
   * they all have it only on request, `mode` says that instead.
   */
  readonly projects: number;
  /** The version agents get there, or would get where it is off. */
  readonly rev: number;
}

export function skillStateOnPage(
  skill: MoorageSkillSummary,
  page: WorkScope,
  products: ReadonlyArray<ProductEntry>,
): SkillStateOnPage {
  const target: MoorageSkillBindingTarget =
    page.project !== null
      ? { kind: "project", slug: page.project.slug }
      : page.product !== null
        ? { kind: "product", slug: page.product.slug }
        : { kind: "everywhere" };
  const here = resolveSkillInheritanceAt({
    skill,
    target,
    parentProductSlug: page.product?.slug ?? null,
  });
  const mode = here.mode ?? "off";
  if (mode !== "off") return { mode, projects: 0, rev: here.rev };
  const rev = newestSkillRevAt(skill, target);
  if (page.project !== null) return { mode, projects: 0, rev };
  const inside = new Set(page.projects.map(({ slug }) => slug));
  const having = projectsByMode(skill, products).filter(
    (entry) => entry.mode !== "off" && inside.has(entry.project.slug),
  );
  if (having.length > 0 && having.every((entry) => entry.mode === "on_request"))
    return { mode: "on_request", projects: 0, rev };
  return { mode, projects: having.length, rev };
}

/** Whether agents get the skill there, such as "On" or "On in 2 projects". */
export const skillStateLabel = (
  { mode, projects }: SkillStateOnPage,
  resolve: MessageResolver,
): string =>
  projects === 0
    ? skillModeLabel(mode, resolve)
    : resolve(
        msg`${plural(
          { count: projects },
          {
            one: part`On in ${{ count: projects }} project`,
            other: part`On in ${{ count: projects }} projects`,
          },
        )}`,
      );

/**
 * The Project a trial is for. Null when it does not get the newest version either: it was removed,
 * the skill moved away from it or is off there, or it stays at a version of its own.
 */
const trialProjectOf = (skill: MoorageSkillSummary, products: ReadonlyArray<ProductEntry>) =>
  projectsAtNewest(skill, products).find(({ slug }) => slug === skill.trial?.project) ?? null;

/** What a trial means, in one line, or null when there is none. */
export function skillTrialText(
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string | null {
  const { headRev, trial } = skill;
  if (!trial) return null;
  const project = trialProjectOf(skill, products);
  return resolve(
    project === null
      ? msg`No project gets version ${{ version: headRev }} yet. Agents stay at version ${{ old: trial.rev }}.`
      : msg`Version ${{ version: headRev }} is only for ${{ project: project.name }} for now. Everywhere else it stays at version ${{ old: trial.rev }}.`,
  );
}

/** Who has the version that was just published. */
export const skillPublishedText = (
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string =>
  skillTrialText(skill, products, resolve) ??
  resolve(msg`${{ name: skill.name }} is now at version ${{ version: skill.headRev }}`);

/**
 * Who gets the next version, or with `rev` the one that going back to it makes. Null when that is
 * everybody, as always.
 */
export function skillReachText(
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
  rev?: number,
): string | null {
  if (!skill.trial) return null;
  if (skill.trial.rev === rev) return resolve(msg("Then it is the same everywhere again."));
  const project = trialProjectOf(skill, products);
  return resolve(
    project === null
      ? msg("No project gets it yet.")
      : msg`Only ${{ project: project.name }} gets it for now.`,
  );
}

const NAMED_PROJECTS = 4;

/** Who gets a suggested change once it is approved. Null while the Projects are not known. */
export function skillNextMessageText(
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string | null {
  if (products.length === 0) return null;
  const trial = skillReachText(skill, products, resolve);
  if (trial !== null) return trial;
  const projects = projectsAtNewest(skill, products);
  const count = projects.length;
  if (count === 0) return resolve(msg("No project gets it yet."));
  if (count > NAMED_PROJECTS)
    return resolve(msg`${{ count }} projects get it with their next message.`);
  const names = projects.map(({ name }) => name).join(", ");
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} project gets it with its next message: ${{ names }}`,
        other: part`${{ count }} projects get it with their next message: ${{ names }}`,
      },
    )}`,
  );
}

/** The places that keep the version in use when going back to `rev` makes a newer one. */
export const placesFixedToHead = (
  { bindings, headRev, trial }: MoorageSkillSummary,
  rev: number,
): ReadonlyArray<MoorageSkillBindingTarget> =>
  // An older server would not move them.
  trial === undefined
    ? []
    : bindings
        .filter(
          ({ pinnedRev, target }) =>
            pinnedRev === headRev &&
            // While a trial goes on, "newest" is an even older version in every other place.
            (trial === null ||
              trial.rev === rev ||
              (target.kind === "project" && target.slug === trial.project)),
        )
        .map(({ target }) => target);

/** For the agent, so not translated. Without `$`, which would run the skill instead. */
export const askToEditSkillPrompt = (name: string): string =>
  `Help me change the managed skill \`${name}\`. Read it with skill_read first, then ask me what to change and suggest the new version with skill_propose. Do not carry out the skill itself. What I want: `;

/** For the agent too. It ends without a question, so a person can add to it or send it as it is. */
export const SAVE_AS_SKILL_PROMPT =
  "Save what we worked out in this conversation as a managed skill: the steps that worked, with my corrections, and without the detours. First look through skill_list with all: true. If a skill there already covers this, change that one instead of adding another. Say in the first sentence of its description when to use it. Suggest it with skill_propose.";

type ThreadToSave = Pick<
  EnvironmentThreadShell,
  "latestUserMessageAt" | "hasPendingApprovals" | "hasPendingUserInput" | "lineage"
>;

/**
 * Whether the request could be sent in the thread now. While an agent waits for an approval or an
 * answer, the message box is for that, and a subagent's thread may have none.
 */
export const threadTakesSaveRequest = (thread: ThreadToSave): boolean =>
  thread.latestUserMessageAt !== null &&
  !thread.hasPendingApprovals &&
  !thread.hasPendingUserInput &&
  thread.lineage.relationshipToParent !== "subagent";

/** What is already in the message box stays, and asking twice adds nothing. */
export const withSaveAsSkillPrompt = (draft: string): string => {
  if (draft.includes(SAVE_AS_SKILL_PROMPT)) return draft;
  const kept = draft.trimEnd();
  return kept === "" ? SAVE_AS_SKILL_PROMPT : `${kept}\n\n${SAVE_AS_SKILL_PROMPT}`;
};
