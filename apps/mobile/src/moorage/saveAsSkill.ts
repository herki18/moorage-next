import { useAtomValue } from "@effect/atom-react";
import { oneRepositorySpelling, repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import {
  threadTakesSaveRequest,
  withSaveAsSkillPrompt,
} from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { scopedThreadKey } from "../lib/scopedEntities";
import { environmentProjects } from "../state/projects";
import {
  getComposerDraftSnapshot,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../state/use-composer-drafts";
import { productsAtom, skillsHomeAtom } from "./products";

const placeKey = (environmentId: string, projectId: string) => `${environmentId}\n${projectId}`;

/** The checkouts of a Project on the server that keeps skills, the only one that takes suggestions. */
const suggestingPlacesAtom = Atom.make((get): ReadonlySet<string> => {
  const { environmentId } = get(skillsHomeAtom);
  if (environmentId === null) return new Set();
  const repositories = new Set(
    get(productsAtom).products.flatMap(({ projects }) =>
      projects.flatMap((project) => repositoryKey(project.repository) ?? []),
    ),
  );
  return new Set(
    get(environmentProjects.projectsAtom)
      .filter(
        (checkout) =>
          checkout.environmentId === environmentId &&
          !checkout.isScratch &&
          checkout.repositoryIdentity != null &&
          repositories.has(
            oneRepositorySpelling(repositoryGroupingKeyOf(checkout.repositoryIdentity)),
          ),
      )
      .map((checkout) => placeKey(checkout.environmentId, checkout.id)),
  );
});

const suggestsAtom = Atom.family((key: string) =>
  Atom.make((get) => get(suggestingPlacesAtom).has(key)),
);

/** Whether the thread's agent can suggest a skill. A list's rows can't each ask `forThread`. */
export function useCanSaveAsSkill(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId"> &
    Parameters<typeof threadTakesSaveRequest>[0],
): boolean {
  const suggests = useAtomValue(suggestsAtom(placeKey(thread.environmentId, thread.projectId)));
  return suggests && threadTakesSaveRequest(thread);
}

/** Puts the request in the thread's message box, for the person to read and send. */
export async function askToSaveAsSkill(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
): Promise<void> {
  await waitForComposerDraftsLoaded();
  const key = scopedThreadKey(thread.environmentId, thread.id);
  setComposerDraftText(key, withSaveAsSkillPrompt(getComposerDraftSnapshot(key).text));
}
