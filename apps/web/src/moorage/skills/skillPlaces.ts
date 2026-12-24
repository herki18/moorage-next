import { skillScopeMatchesContext } from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageResolvedSkill,
  MoorageSkillScope,
  MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";

import type { WorkScope } from "../products/data";

/** Whether something that belongs to `scope` is on the page of a Product or Project. */
export const isOnPage = (scope: MoorageSkillScope, page: WorkScope): boolean =>
  skillScopeMatchesContext({
    skill: { scope },
    productSlug: page.product?.slug ?? null,
    projectSlug: page.project?.slug ?? null,
    productProjectSlugs: new Set(page.projects.map(({ slug }) => slug)),
  });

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
