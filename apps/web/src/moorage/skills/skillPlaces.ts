import {
  projectsSeeingSkill,
  resolveSkillInheritanceAt,
  skillScopeMatchesContext,
} from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageResolvedSkill,
  MoorageSkillActivationMode,
  MoorageSkillScope,
  MoorageSkillSummary,
  MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";

import type { ProductEntry, ProjectEntry, WorkScope } from "../products/data";

/** Whether something that belongs to `scope` is on the page of a Product or Project. */
export const isOnPage = (scope: MoorageSkillScope, page: WorkScope): boolean =>
  skillScopeMatchesContext({
    skill: { scope },
    productSlug: page.product?.slug ?? null,
    projectSlug: page.project?.slug ?? null,
    productProjectSlugs: new Set(page.projects.map(({ slug }) => slug)),
  });

/** The Projects whose agents get the skill. */
export function projectsWithSkill(
  skill: MoorageSkillSummary,
  products: ReadonlyArray<ProductEntry>,
): ReadonlyArray<ProjectEntry> {
  const allowed = new Set(projectsSeeingSkill(skill, products));
  return products.flatMap((product) =>
    product.projects.filter((project) => {
      if (!allowed.has(project)) return false;
      const { mode } = resolveSkillInheritanceAt({
        skill,
        target: { kind: "project", slug: project.slug },
        parentProductSlug: product.slug,
      });
      return mode === "listed" || mode === "on_request";
    }),
  );
}

export interface SkillStateOnPage {
  readonly mode: MoorageSkillActivationMode;
  /** Where it is off for the page's Product or everywhere: the Projects in it that have it on. */
  readonly projects: number;
}

export function skillStateOnPage(
  skill: MoorageSkillSummary,
  page: WorkScope,
  products: ReadonlyArray<ProductEntry>,
): SkillStateOnPage {
  const mode =
    resolveSkillInheritanceAt({
      skill,
      target:
        page.project !== null
          ? { kind: "project", slug: page.project.slug }
          : page.product !== null
            ? { kind: "product", slug: page.product.slug }
            : { kind: "everywhere" },
      parentProductSlug: page.product?.slug ?? null,
    }).mode ?? "off";
  if (mode !== "off" || page.project !== null) return { mode, projects: 0 };
  const inside = new Set(page.projects.map(({ slug }) => slug));
  return {
    mode,
    projects: projectsWithSkill(skill, products).filter(({ slug }) => inside.has(slug)).length,
  };
}

export interface SkillOfThread {
  readonly name: string;
  /** The version its last turn worked with. */
  readonly given: number | null;
  /** What its next turn gets. */
  readonly next: MoorageResolvedSkill | null;
}

/** Every skill of a thread's last or next turn, with what differs between the two. */
export function skillsOfThread({
  given,
  skills,
}: Pick<MoorageThreadSkills, "given" | "skills">): ReadonlyArray<SkillOfThread> {
  const had = new Map(given?.map(({ name, rev }) => [name, rev]));
  const gone = new Map(had);
  for (const { name } of skills) gone.delete(name);
  return [
    ...skills.map((next) => ({ name: next.name, given: had.get(next.name) ?? null, next })),
    ...Array.from(gone, ([name, rev]) => ({ name, given: rev, next: null })),
  ];
}
