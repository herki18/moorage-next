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

function projectsByMode(skill: MoorageSkillSummary, products: ReadonlyArray<ProductEntry>) {
  const allowed = new Set(projectsSeeingSkill(skill, products));
  return products.flatMap((product) =>
    product.projects
      .filter((project) => allowed.has(project))
      .map((project) => ({
        project,
        mode:
          resolveSkillInheritanceAt({
            skill,
            target: { kind: "project", slug: project.slug },
            parentProductSlug: product.slug,
          }).mode ?? "off",
      })),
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

export interface SkillStateOnPage {
  readonly mode: MoorageSkillActivationMode;
  /**
   * Where it is off for the page's Product or everywhere: the Projects in it that have it on. When
   * they all have it only on request, `mode` says that instead.
   */
  readonly projects: number;
  /** The version agents get there, or the newest one where it is off. */
  readonly rev: number;
}

export function skillStateOnPage(
  skill: MoorageSkillSummary,
  page: WorkScope,
  products: ReadonlyArray<ProductEntry>,
): SkillStateOnPage {
  const here = resolveSkillInheritanceAt({
    skill,
    target:
      page.project !== null
        ? { kind: "project", slug: page.project.slug }
        : page.product !== null
          ? { kind: "product", slug: page.product.slug }
          : { kind: "everywhere" },
    parentProductSlug: page.product?.slug ?? null,
  });
  const mode = here.mode ?? "off";
  if (mode !== "off") return { mode, projects: 0, rev: here.pinnedRev ?? skill.headRev };
  const rev = skill.headRev;
  if (page.project !== null) return { mode, projects: 0, rev };
  const inside = new Set(page.projects.map(({ slug }) => slug));
  const having = projectsByMode(skill, products).filter(
    (entry) => entry.mode !== "off" && inside.has(entry.project.slug),
  );
  if (having.length > 0 && having.every((entry) => entry.mode === "on_request"))
    return { mode: "on_request", projects: 0, rev };
  return { mode, projects: having.length, rev };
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
