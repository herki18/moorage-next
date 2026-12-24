import type {
  MoorageSkillActivationMode,
  MoorageSkillBinding,
  MoorageSkillBindingTarget,
  MoorageSkillScope,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";

export interface SkillInheritanceDecision {
  readonly mode: MoorageSkillActivationMode | null;
  readonly pinnedRev: number | null;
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
  readonly skill: MoorageSkillSummary;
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

export function buildStarterSkillMd(name: string, description: string): string {
  const safeDescription = description.includes(": ") ? JSON.stringify(description) : description;
  return [
    "---",
    `name: ${name}`,
    `description: ${safeDescription}`,
    "---",
    "",
    `# ${name}`,
    "",
    "Describe when agents should use this skill and the steps to follow.",
    "",
  ].join("\n");
}

export function resolveSkillScopeSlugName(
  scope: MoorageSkillScope,
  resolveName?: (kind: "product" | "project", slug: string) => string | undefined,
): string | null {
  if (scope.kind === "shared") return null;
  return resolveName?.(scope.kind, scope.slug) ?? scope.slug;
}

export function resolveSkillTargetSlugName(
  target: MoorageSkillBindingTarget,
  resolveName?: (kind: "product" | "project", slug: string) => string | undefined,
): string | null {
  if (target.kind === "everywhere") return null;
  return resolveName?.(target.kind, target.slug) ?? target.slug;
}
