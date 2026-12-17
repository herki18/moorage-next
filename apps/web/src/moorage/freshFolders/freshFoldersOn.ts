import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { freshFoldersOn } from "@t3tools/client-runtime/moorage-fresh-folders";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, useProject } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";

/** Whether new threads of the project start in a fresh folder on that computer. */
export function readFreshFoldersOn(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const project = readProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === projectId,
  );
  return freshFoldersOn(
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
    project ?? null,
  );
}

export function useFreshFoldersOn(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const project = useProject(projectId === null ? null : scopeProjectRef(environmentId, projectId));
  return freshFoldersOn(useAtomValue(environmentServerConfigsAtom).get(environmentId), project);
}
