import { useAtomValue } from "@effect/atom-react";
import { oneRepositorySpelling, repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import type { ProductEntry, ProjectEntry } from "@t3tools/client-runtime/moorage-sample-work";
import {
  resolveSkillScopeSlugName,
  resolveSkillTargetSlugName,
} from "@t3tools/client-runtime/moorage-skills";
import { selectGroupDefaultProject } from "@t3tools/client-runtime/state/project-grouping";
import {
  type AtomCommand,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import {
  type MoorageResolvedSkillSet,
  type MoorageSkillBindingTarget,
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillFileChange,
  MoorageSkillInvalidBundleError,
  type MoorageSkillLifecycleInput,
  MoorageSkillNameTakenError,
  MoorageSkillNotFoundError,
  type MoorageSkillProposalDecisionInput,
  type MoorageSkillResetBindingInput,
  MoorageSkillRetiredError,
  MoorageSkillRevisionConflictError,
  type MoorageSkillRevisionDetail,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSetBindingInput,
  type MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Schema from "effect/Schema";
import { getMessages, msg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../state/atom-registry";
import { useEnvironmentQuery } from "../state/query";
import { skillsEnvironment, skillsHomeAtom, skillsHomeWaitingAtom, useProducts } from "./products";

const isNotFound = Schema.is(MoorageSkillNotFoundError);
const isInvalidBundle = Schema.is(MoorageSkillInvalidBundleError);
const isRevisionConflict = Schema.is(MoorageSkillRevisionConflictError);
const isScopeViolation = Schema.is(MoorageSkillScopeViolationError);
const isNameTaken = Schema.is(MoorageSkillNameTakenError);
const isRetired = Schema.is(MoorageSkillRetiredError);

const EMPTY_SKILLS: ReadonlyArray<MoorageSkillSummary> = [];

const BUNDLE_ERROR_LABELS: Record<MoorageSkillInvalidBundleError["reason"], string | Msg> = {
  "missing-skill-md": msg("SKILL.md is required in every skill bundle."),
  "cannot-delete-skill-md": msg("SKILL.md cannot be deleted."),
  "too-many-files": msg("This bundle exceeds the 64 file limit."),
  "file-too-large": msg("A file exceeds the 256 KB limit."),
  "bundle-too-large": msg("Total bundle size exceeds the 1 MB limit."),
  "binary-content": msg("Binary files are not allowed in skill bundles."),
  "invalid-path": msg("Files must live at SKILL.md, references/*, or scripts/* with valid names."),
  "duplicate-path": msg("Two files collide by case-insensitive path."),
  "executable-outside-scripts": msg("Only files under scripts/ can be marked executable."),
  "frontmatter-missing": msg("SKILL.md must begin with YAML frontmatter (--- ... ---)."),
  "frontmatter-invalid": msg("SKILL.md YAML frontmatter could not be parsed."),
  "frontmatter-name-mismatch": msg("SKILL.md frontmatter `name` must match the skill name."),
  "frontmatter-forbidden-yaml": msg(
    "YAML anchors, aliases, tags, and multi-doc markers are not allowed.",
  ),
  "frontmatter-allowed-tools-forbidden": msg("Frontmatter `allowed-tools` is not allowed here."),
  "description-missing": msg("SKILL.md frontmatter must include a non-empty `description`."),
  "replace-not-found": msg("Text to replace was not found in the file."),
  "replace-ambiguous": msg("Text to replace matched multiple places in the file."),
  "file-not-found": msg("Target file does not exist in this skill."),
};

/** The home environment that keeps Moorage Skills, if known and supported. */
export function useSkillsHome(): {
  readonly environmentId: EnvironmentId | null;
  readonly keepsSkills: boolean;
  readonly waiting: boolean;
} {
  const environmentId = useAtomValue(skillsHomeAtom);
  const waiting = useAtomValue(skillsHomeWaitingAtom);
  return {
    environmentId,
    keepsSkills: environmentId !== null,
    waiting,
  };
}

/** All Skills on the home server (including retired ones, filtered by the UI). */
export function useSkillsList(): {
  readonly skills: ReadonlyArray<MoorageSkillSummary>;
  readonly pendingProposals: number;
  readonly revision: number;
  readonly loading: boolean;
  readonly waiting: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : skillsEnvironment.list({ environmentId, input: { includeRetired: true } }),
  );
  return {
    skills: query.data?.skills ?? EMPTY_SKILLS,
    pendingProposals: query.data?.pendingProposals ?? 0,
    revision: query.data?.revision ?? 0,
    loading: environmentId !== null && query.data === null && query.error === null,
    waiting: query.isPending,
    error: query.error,
    refresh: query.refresh,
  };
}

/** Full detail, head files, revisions, and proposals for one Skill. */
export function useSkillDetail(name: string | null): {
  readonly detail: MoorageSkillDetail | null;
  readonly loading: boolean;
  readonly notFound: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null || name === null
      ? null
      : skillsEnvironment.detail({ environmentId, input: { name } }),
  );
  return {
    detail: query.data,
    loading: environmentId !== null && name !== null && query.data === null && query.error === null,
    notFound: isNotFound(query.failure),
    error: query.error,
    refresh: query.refresh,
  };
}

/** One historical revision snapshot for a Skill. */
export function useSkillRevision(
  name: string | null,
  rev: number | null,
): {
  readonly revision: MoorageSkillRevisionDetail | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null || name === null || rev === null
      ? null
      : skillsEnvironment.revision({ environmentId, input: { name, rev } }),
  );
  return {
    revision: query.data,
    loading:
      environmentId !== null &&
      name !== null &&
      rev !== null &&
      query.data === null &&
      query.error === null,
    error: query.error,
    refresh: query.refresh,
  };
}

/** Resolved active Skills for a Moorage project slug. */
export function useResolvedProjectSkills(projectSlug: string | null): {
  readonly resolved: MoorageResolvedSkillSet | null;
  readonly loading: boolean;
  readonly error: string | null;
} {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null || projectSlug === null
      ? null
      : skillsEnvironment.resolved({ environmentId, input: { project: projectSlug } }),
  );
  return {
    resolved: query.data,
    loading:
      environmentId !== null && projectSlug !== null && query.data === null && query.error === null,
    error: query.error,
  };
}

function checkoutRepositoryKey(checkout: EnvironmentProject): string | null {
  if (checkout.isScratch || checkout.repositoryIdentity == null) return null;
  return oneRepositorySpelling(repositoryGroupingKeyOf(checkout.repositoryIdentity));
}

/** Matches a checked-out T3 project folder to its Moorage Project entry, if registered. */
export function findMoorageProjectForCheckout(
  products: ReadonlyArray<ProductEntry>,
  checkout: EnvironmentProject | null,
): ProjectEntry | null {
  if (checkout === null) return null;
  const key = checkoutRepositoryKey(checkout);
  if (key === null) return null;
  for (const product of products) {
    for (const project of product.projects) {
      if (repositoryKey(project.repository) === key) {
        return project;
      }
    }
  }
  return null;
}

/** Resolves active Moorage Skills for the T3 checkout a chat composer targets. */
export function useResolvedMoorageSkillsForCheckout(
  checkout: EnvironmentProject | null,
): MoorageResolvedSkillSet | null {
  const { keepsSkills } = useSkillsHome();
  const { products } = useProducts();
  const matchedProject = keepsSkills ? findMoorageProjectForCheckout(products, checkout) : null;
  const { resolved } = useResolvedProjectSkills(matchedProject?.slug ?? null);
  return keepsSkills ? resolved : null;
}

function checkoutsForMoorageProjects(
  moorageProjects: ReadonlyArray<ProjectEntry>,
  checkouts: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  const keys = new Set(
    moorageProjects.flatMap((project) => {
      const key = repositoryKey(project.repository);
      return key === null ? [] : [key];
    }),
  );
  if (keys.size === 0) return [];
  return checkouts.filter((checkout) => {
    const key = checkoutRepositoryKey(checkout);
    return key !== null && keys.has(key);
  });
}

function pickPreferredCheckout(
  candidates: ReadonlyArray<EnvironmentProject>,
  preferredEnvironmentId: EnvironmentId | null,
): EnvironmentProject | null {
  if (candidates.length === 0) return null;
  const onPreferred =
    preferredEnvironmentId === null
      ? []
      : candidates.filter((checkout) => checkout.environmentId === preferredEnvironmentId);
  return selectGroupDefaultProject(onPreferred.length > 0 ? onPreferred : candidates) ?? null;
}

/**
 * Picks the best checked-out T3 project to open an "Ask an agent to edit" thread for `skill`:
 * the skill's own Project checkout first, then a Product checkout, then the active Work scope,
 * then any checked-out Moorage project, and finally any connected project checkout.
 */
export function findCheckoutForSkill(input: {
  readonly skill: MoorageSkillSummary;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly checkouts: ReadonlyArray<EnvironmentProject>;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly activeScopeProjects?: ReadonlyArray<ProjectEntry>;
}): EnvironmentProject | null {
  const { skill, products, checkouts, preferredEnvironmentId, activeScopeProjects } = input;
  if (checkouts.length === 0) return null;

  if (skill.scope.kind === "project") {
    const projectSlug = skill.scope.slug;
    const ownerProduct = products.find((product) =>
      product.projects.some((project) => project.slug === projectSlug),
    );
    const ownerProject = ownerProduct?.projects.find((project) => project.slug === projectSlug);
    if (ownerProject) {
      const direct = pickPreferredCheckout(
        checkoutsForMoorageProjects([ownerProject], checkouts),
        preferredEnvironmentId,
      );
      if (direct !== null) return direct;
    }
    if (ownerProduct) {
      const sibling = pickPreferredCheckout(
        checkoutsForMoorageProjects(ownerProduct.projects, checkouts),
        preferredEnvironmentId,
      );
      if (sibling !== null) return sibling;
    }
  } else if (skill.scope.kind === "product") {
    const productSlug = skill.scope.slug;
    const ownerProduct = products.find((product) => product.slug === productSlug);
    if (ownerProduct) {
      const productCheckout = pickPreferredCheckout(
        checkoutsForMoorageProjects(ownerProduct.projects, checkouts),
        preferredEnvironmentId,
      );
      if (productCheckout !== null) return productCheckout;
    }
  }

  if (activeScopeProjects && activeScopeProjects.length > 0) {
    const scopedCheckout = pickPreferredCheckout(
      checkoutsForMoorageProjects(activeScopeProjects, checkouts),
      preferredEnvironmentId,
    );
    if (scopedCheckout !== null) return scopedCheckout;
  }

  const allMoorageProjects = products.flatMap((product) => product.projects);
  const anyMoorageCheckout = pickPreferredCheckout(
    checkoutsForMoorageProjects(allMoorageProjects, checkouts),
    preferredEnvironmentId,
  );
  if (anyMoorageCheckout !== null) return anyMoorageCheckout;

  const nonScratch = checkouts.filter((checkout) => !checkout.isScratch);
  return pickPreferredCheckout(
    nonScratch.length > 0 ? nonScratch : checkouts,
    preferredEnvironmentId,
  );
}

/** Whether this device may edit skills, bindings, and lifecycle (guest links are read-only). */
export function useMayChangeSkills(): boolean {
  const home = useAtomValue(skillsHomeAtom);
  return useAtomValue(skillsEnvironment.publish.permissionAtom(home));
}

/** Approving proposals requires both operate and settings-write scopes. */
export function useMayApproveSkillProposal(): boolean {
  const home = useAtomValue(skillsHomeAtom);
  const canOperate = useAtomValue(skillsEnvironment.publish.permissionAtom(home));
  const canApprove = useAtomValue(skillsEnvironment.approveProposal.permissionAtom(home));
  return canOperate && canApprove;
}

function makeScopeNameResolver(products: ReadonlyArray<ProductEntry>) {
  return (kind: "product" | "project", slug: string): string | undefined => {
    if (kind === "product") {
      return products.find((entry) => entry.slug === slug)?.name;
    }
    for (const product of products) {
      const project = product.projects.find((entry) => entry.slug === slug);
      if (project) return project.name;
    }
    return undefined;
  };
}

export function formatSkillActor(
  actor: MoorageWorkActor | null | undefined,
  resolve: MessageResolver,
): string {
  if (!actor) return resolve(msg("someone"));
  if (actor.name && actor.name.trim() !== "") return actor.name;
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- MoorageWorkActor.client is an agent display label, not an RPC client
  if (actor.type === "agent") return actor.client ?? resolve(msg("Agent"));
  return resolve(msg("Person"));
}

export function formatSkillScope(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string {
  if (scope.kind === "shared") return resolve(msg({ context: "skill scope" })`Shared`);
  const resolved = resolveSkillScopeSlugName(scope, makeScopeNameResolver(products));
  return resolved ?? scope.slug;
}

export function formatSkillTarget(
  target: MoorageSkillBindingTarget,
  products: ReadonlyArray<ProductEntry>,
  resolve: MessageResolver,
): string {
  if (target.kind === "everywhere") {
    return resolve(msg({ context: "skill binding target" })`Everywhere`);
  }
  const resolved = resolveSkillTargetSlugName(target, makeScopeNameResolver(products));
  return resolved ?? target.slug;
}

export function formatSkillBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSkillError(error: unknown, resolve: MessageResolver): string {
  if (isInvalidBundle(error)) {
    const label = resolve(BUNDLE_ERROR_LABELS[error.reason]);
    return error.path && error.path !== "." ? `${error.path}: ${label}` : label;
  }
  if (isRevisionConflict(error)) {
    return resolve(
      msg`Changed on the server while editing (now at revision ${{ revision: error.actualRevision }}).`,
    );
  }
  if (isNameTaken(error)) {
    return resolve(msg`A skill named $${{ name: error.skillName }} already exists.`);
  }
  if (isRetired(error)) {
    return resolve(msg`Skill $${{ name: error.skillName }} is retired. Unretire it first.`);
  }
  if (isScopeViolation(error)) {
    if (error.reason === "bindings-above-new-scope") {
      return resolve(msg("Reset higher bindings before narrowing ownership."));
    }
    if (error.reason === "target-above-scope") {
      return resolve(msg("Bindings cannot sit above the skill's ownership scope."));
    }
    return error.message;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return resolve(msg("It was not saved. Try again in a moment."));
}

/** Null when it was saved; otherwise a message to show the person. */
async function send<W, A, E>(
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: W }, A, E>,
  input: W,
): Promise<string | null> {
  const m = await getMessages();
  const home = appAtomRegistry.get(skillsHomeAtom);
  if (home === null) return m(msg("Still connecting to the server that keeps Skills."));
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    { environmentId: home, input },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return null;
  return formatSkillError(squashAtomCommandFailure(result), m);
}

function computeRestoreChanges(
  headFiles: ReadonlyArray<MoorageSkillFile>,
  targetFiles: ReadonlyArray<MoorageSkillFile>,
): ReadonlyArray<MoorageSkillFileChange> {
  const headByPath = new Map(headFiles.map((file) => [file.path, file]));
  const targetByPath = new Map(targetFiles.map((file) => [file.path, file]));
  const changes: Array<MoorageSkillFileChange> = [];

  for (const [path] of headByPath) {
    if (path === "SKILL.md") continue;
    if (!targetByPath.has(path)) {
      changes.push({ path, delete: true });
    }
  }

  const sortedTarget = [...targetFiles].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  for (const file of sortedTarget) {
    const current = headByPath.get(file.path);
    if (
      current === undefined ||
      current.text !== file.text ||
      current.executable !== file.executable
    ) {
      changes.push({
        path: file.path,
        text: file.text,
        executable: file.executable,
      });
    }
  }
  return changes;
}

export const setSkillBinding = (input: MoorageSkillSetBindingInput) =>
  send(skillsEnvironment.setBinding, input);

export const resetSkillBinding = (input: MoorageSkillResetBindingInput) =>
  send(skillsEnvironment.resetBinding, input);

export const approveSkillProposal = (input: MoorageSkillProposalDecisionInput) =>
  send(skillsEnvironment.approveProposal, input);

export const rejectSkillProposal = (input: MoorageSkillProposalDecisionInput) =>
  send(skillsEnvironment.rejectProposal, input);

export const retireSkill = (input: MoorageSkillLifecycleInput) =>
  send(skillsEnvironment.retire, input);

export const unretireSkill = (input: MoorageSkillLifecycleInput) =>
  send(skillsEnvironment.unretire, input);

/** Publishes a new revision matching the exact files of `targetRev`. */
export async function restoreSkillRevision(
  detail: MoorageSkillDetail,
  targetRev: number,
): Promise<string | null> {
  const m = await getMessages();
  const home = appAtomRegistry.get(skillsHomeAtom);
  if (home === null) return m(msg("Still connecting to the server that keeps Skills."));

  const snapshot = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.revision({
      environmentId: home,
      input: { name: detail.skill.name, rev: targetRev },
    }),
    { reportFailure: false, reportDefect: false },
  );
  if (snapshot._tag !== "Success") {
    return formatSkillError(squashAtomCommandFailure(snapshot), m);
  }

  const changes = computeRestoreChanges(detail.headFiles, snapshot.value.files);
  if (changes.length === 0) {
    return m(msg`v${{ rev: targetRev }} already matches the current revision.`);
  }

  return send(skillsEnvironment.publish, {
    name: detail.skill.name,
    expectedRevision: detail.skill.revision,
    changes,
    note: `Restore v${targetRev}`,
  });
}
