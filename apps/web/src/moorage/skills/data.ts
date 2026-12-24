/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import {
  resolveSkillScopeSlugName,
  resolveSkillTargetSlugName,
} from "@t3tools/client-runtime/moorage-skills";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageResolvedSkillSet,
  type MoorageSkillBindingTarget,
  type MoorageSkillCreateInput,
  type MoorageSkillDetail,
  MoorageSkillInvalidBundleError,
  type MoorageSkillLifecycleInput,
  MoorageSkillNameTakenError,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  type MoorageSkillProposalDecisionInput,
  type MoorageSkillPublishInput,
  type MoorageSkillResetBindingInput,
  MoorageSkillRetiredError,
  MoorageSkillRevisionConflictError,
  type MoorageSkillRevisionDetail,
  type MoorageSkillScope,
  MoorageSkillScopeViolationError,
  type MoorageSkillSetBindingInput,
  type MoorageSkillSetScopeInput,
  type MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { mSource } from "gt-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import type { ProductEntry } from "../products/data";
import {
  keepsSkillsAtom,
  send,
  skillsEnvironment,
  skillsServerAtom,
  useProductsState,
} from "../products/store";

const isNotFound = Schema.is(MoorageSkillNotFoundError);
const isInvalidBundle = Schema.is(MoorageSkillInvalidBundleError);
const isRevisionConflict = Schema.is(MoorageSkillRevisionConflictError);
const isScopeViolation = Schema.is(MoorageSkillScopeViolationError);
const isNameTaken = Schema.is(MoorageSkillNameTakenError);
const isRetired = Schema.is(MoorageSkillRetiredError);

const EMPTY_SKILLS: ReadonlyArray<MoorageSkillSummary> = [];
const EMPTY_PROPOSALS: ReadonlyArray<MoorageSkillProposal> = [];
const NO_KEEPS_SKILLS_ATOM = Atom.make(false);

export function useSkillsHome() {
  const { home } = useProductsState();
  const environmentId = useAtomValue(skillsServerAtom);
  const keepsSkills = useAtomValue(
    home.server === null ? NO_KEEPS_SKILLS_ATOM : keepsSkillsAtom(home.server.id),
  );
  return {
    home,
    environmentId,
    keepsSkills: home.server !== null && keepsSkills,
  };
}

export function useSkillsList() {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : skillsEnvironment.list({ environmentId, input: { includeRetired: true } }),
    mSource,
  );
  return {
    skills: query.data?.skills ?? EMPTY_SKILLS,
    pendingProposals: query.data?.pendingProposals ?? 0,
    revision: query.data?.revision ?? 0,
    loading: environmentId !== null && query.data === null && query.error === null,
    waiting: query.isPending,
    error: query.error,
    retry: query.refresh,
  };
}

export function useSkillDetail(name: string | null) {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null || name === null
      ? null
      : skillsEnvironment.detail({ environmentId, input: { name } }),
    mSource,
  );
  return {
    detail: query.data,
    loading: environmentId !== null && name !== null && query.data === null && query.error === null,
    notFound: isNotFound(query.failure),
    error: query.error,
    refresh: query.refresh,
  };
}

export function useSkillRevision(name: string | null, rev: number | null) {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null || name === null || rev === null
      ? null
      : skillsEnvironment.revision({ environmentId, input: { name, rev } }),
    mSource,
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

export function usePendingSkillProposals(name?: string) {
  const { environmentId } = useSkillsHome();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : skillsEnvironment.proposals({
          environmentId,
          input: name === undefined ? { status: "pending" } : { name, status: "pending" },
        }),
    mSource,
  );
  return {
    proposals: query.data?.proposals ?? EMPTY_PROPOSALS,
    loading: environmentId !== null && query.data === null && query.error === null,
    error: query.error,
    refresh: query.refresh,
  };
}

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
    mSource,
  );
  return {
    resolved: query.data,
    loading:
      environmentId !== null && projectSlug !== null && query.data === null && query.error === null,
    error: query.error,
  };
}

export function useMayChangeSkills(): boolean {
  const { server, connected } = useProductsState().home;
  const allowed = useAtomValue(skillsEnvironment.publish.permissionAtom(server?.id ?? null));
  return !connected || allowed;
}

export function useMayApproveProposals(): boolean {
  const { server, connected } = useProductsState().home;
  const operateAllowed = useAtomValue(skillsEnvironment.publish.permissionAtom(server?.id ?? null));
  const settingsAllowed = useAtomValue(
    skillsEnvironment.approveProposal.permissionAtom(server?.id ?? null),
  );
  return !connected || (operateAllowed && settingsAllowed);
}

export function formatSkillActor(actor: MoorageWorkActor | null | undefined): string {
  if (!actor) return "someone";
  if (actor.name && actor.name.trim() !== "") return actor.name;
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- MoorageWorkActor.client is an agent display label, not an RPC client
  if (actor.type === "agent") return actor.client ?? "Agent";
  return "Person";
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

export function formatSkillScope(
  scope: MoorageSkillScope,
  products: ReadonlyArray<ProductEntry>,
): string {
  if (scope.kind === "shared") return "Shared";
  const resolved = resolveSkillScopeSlugName(scope, makeScopeNameResolver(products));
  return resolved ?? scope.slug;
}

export function formatSkillTarget(
  target: MoorageSkillBindingTarget,
  products: ReadonlyArray<ProductEntry>,
): string {
  if (target.kind === "everywhere") return "Everywhere";
  const resolved = resolveSkillTargetSlugName(target, makeScopeNameResolver(products));
  return resolved ?? target.slug;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const BUNDLE_ERROR_LABELS: Record<MoorageSkillInvalidBundleError["reason"], string> = {
  "missing-skill-md": "SKILL.md is required in every skill bundle.",
  "cannot-delete-skill-md": "SKILL.md cannot be deleted.",
  "too-many-files": "This bundle exceeds the 64 file limit.",
  "file-too-large": "A file exceeds the 256 KB limit.",
  "bundle-too-large": "Total bundle size exceeds the 1 MB limit.",
  "binary-content": "Binary files are not allowed in skill bundles.",
  "invalid-path": "Files must live at SKILL.md, references/*, or scripts/* with valid names.",
  "duplicate-path": "Two files collide by case-insensitive path.",
  "executable-outside-scripts": "Only files under scripts/ can be marked executable.",
  "frontmatter-missing": "SKILL.md must begin with YAML frontmatter (--- ... ---).",
  "frontmatter-invalid": "SKILL.md YAML frontmatter could not be parsed.",
  "frontmatter-name-mismatch": "SKILL.md frontmatter `name` must match the skill name.",
  "frontmatter-forbidden-yaml":
    "YAML anchors, aliases, tags, and multi-doc markers are not allowed.",
  "frontmatter-allowed-tools-forbidden": "Frontmatter `allowed-tools` is not allowed here.",
  "description-missing": "SKILL.md frontmatter must include a non-empty `description`.",
  "replace-not-found": "Text to replace was not found in the file.",
  "replace-ambiguous": "Text to replace matched multiple places in the file.",
  "file-not-found": "Target file does not exist in this skill.",
};

export function formatSkillError(
  error: unknown,
  fallback: string,
  products: ReadonlyArray<ProductEntry> = [],
): string {
  if (isInvalidBundle(error)) {
    const label = BUNDLE_ERROR_LABELS[error.reason] ?? error.message;
    return error.path && error.path !== "." ? `${error.path}: ${label}` : label;
  }
  if (isRevisionConflict(error)) {
    return `Changed on the server while editing (now at revision ${error.actualRevision}).`;
  }
  if (isNameTaken(error)) {
    return `A skill named "$${error.skillName}" already exists.`;
  }
  if (isRetired(error)) {
    return `Skill "$${error.skillName}" is retired. Unretire it before editing.`;
  }
  if (isScopeViolation(error)) {
    if (error.reason === "bindings-above-new-scope") {
      const targets = (error.blockingTargets ?? [])
        .map((target) => formatSkillTarget(target, products))
        .join(", ");
      return targets
        ? `Reset higher bindings first (${targets}) before narrowing ownership.`
        : "Reset higher bindings before narrowing ownership.";
    }
    if (error.reason === "target-above-scope") {
      return "Bindings cannot sit above the skill's ownership scope.";
    }
    return error.message;
  }
  return fallback;
}

export async function createSkill(input: MoorageSkillCreateInput) {
  return send(skillsEnvironment.create, input);
}

export async function publishSkill(input: MoorageSkillPublishInput) {
  return send(skillsEnvironment.publish, input);
}

export async function setSkillBinding(input: MoorageSkillSetBindingInput) {
  return send(skillsEnvironment.setBinding, input);
}

export async function resetSkillBinding(input: MoorageSkillResetBindingInput) {
  return send(skillsEnvironment.resetBinding, input);
}

export async function setSkillScope(input: MoorageSkillSetScopeInput) {
  return send(skillsEnvironment.setScope, input);
}

export async function retireSkill(input: MoorageSkillLifecycleInput) {
  return send(skillsEnvironment.retire, input);
}

export async function unretireSkill(input: MoorageSkillLifecycleInput) {
  return send(skillsEnvironment.unretire, input);
}

export async function approveSkillProposal(input: MoorageSkillProposalDecisionInput) {
  return send(skillsEnvironment.approveProposal, input);
}

export async function rejectSkillProposal(input: MoorageSkillProposalDecisionInput) {
  return send(skillsEnvironment.rejectProposal, input);
}

export async function readSkillDetailOnce(
  environmentId: EnvironmentId,
  name: string,
): Promise<MoorageSkillDetail | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.detail({ environmentId, input: { name } }),
    { reportFailure: false, reportDefect: false, refresh: true },
  );
  return result._tag === "Success" ? result.value : null;
}

export async function readSkillRevisionOnce(
  environmentId: EnvironmentId,
  name: string,
  rev: number,
): Promise<MoorageSkillRevisionDetail | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.revision({ environmentId, input: { name, rev } }),
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" ? result.value : null;
}
