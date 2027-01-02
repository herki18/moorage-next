import {
  mergeMoorageSkillsIntoProviderSkills,
  providerSkillSearchText,
  type ProviderSkillSourceKind,
  resolveProviderSkillsForCwd,
  resolveProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import type { MoorageThreadSkills } from "@t3tools/contracts/moorageSkills";
import type { ServerProvider } from "@t3tools/contracts/server";

import { deriveProviderInstanceEntries } from "~/providerInstances";
import { ALL_SCOPE } from "../products/data";
import { findScope } from "../products/store";

/** A skill agents have by themselves: from the repository, the person's home folder or a plugin. */
export interface OwnSkill {
  readonly name: string;
  readonly description: string;
  readonly kind: ProviderSkillSourceKind;
  readonly agents: ReadonlyArray<string>;
}

/** What the agents of a computer have of their own in a folder, without their copies of managed skills. */
export function ownSkillsOf(
  providers: ReadonlyArray<ServerProvider>,
  folder: string,
  managed: Pick<MoorageThreadSkills, "skills"> | null,
): ReadonlyArray<OwnSkill> {
  const found = new Map<string, OwnSkill>();
  for (const { displayName, snapshot, enabled } of deriveProviderInstanceEntries(providers)) {
    if (!enabled) continue;
    const skills = mergeMoorageSkillsIntoProviderSkills(
      resolveProviderSkillsForCwd(snapshot, folder),
      managed,
      snapshot.driver,
    );
    for (const skill of skills) {
      const kind = resolveProviderSkillSourceKind(skill);
      if (kind === "moorage" || !skill.enabled) continue;
      const key = `${kind}:${providerSkillSearchText(skill.name)}`;
      const known = found.get(key);
      found.set(key, {
        name: skill.name,
        kind,
        description: known?.description || (skill.shortDescription ?? skill.description ?? ""),
        agents: [...(known?.agents ?? []), displayName],
      });
    }
  }
  return [...found.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

export const sameSkillName = (left: string, right: string) =>
  providerSkillSearchText(left) === providerSkillSearchText(right);

const MANAGED_SKILL_PATH = /^moorage:\/\/skills\/([^/@]+)/;

/** The managed skill a mention in a message stands for, from the path its menu entry has. */
export const managedSkillOfPath = (path: string): string | null =>
  MANAGED_SKILL_PATH.exec(path)?.[1] ?? null;

/** The Skills page of the first of these Projects that this app shows, with a skill open. */
export function skillsPageOf(projects: ReadonlyArray<string>, skill?: string) {
  return {
    to: "/products/$projectSlug",
    params: { projectSlug: projects.find((slug) => findScope(slug) !== undefined) ?? ALL_SCOPE },
    search: { view: "skills", skill },
  } as const;
}
