import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  freshFolderEnvMode,
  freshFoldersOn,
  freshFoldersServed,
  type FreshFoldersFolder,
} from "@t3tools/client-runtime/moorage-fresh-folders";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode } from "@t3tools/contracts/environment";

import { readProducts, useProducts } from "~/moorage/products/store";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, useProject } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";

const configOf = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);

/** Whether that computer knows fresh folders, whatever its settings. */
export const readFreshFoldersServed = (environmentId: EnvironmentId) =>
  freshFoldersServed(configOf(environmentId));

/** Whether new threads of the project start in a fresh folder on that computer. */
export function readFreshFoldersOn(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const project = readProjects().find(
    (entry) => entry.environmentId === environmentId && entry.id === projectId,
  );
  return freshFoldersOn(configOf(environmentId), project, readProducts());
}

export function useFreshFoldersOn(environmentId: EnvironmentId, projectId: ProjectId | null) {
  const project = useProject(projectId === null ? null : scopeProjectRef(environmentId, projectId));
  return freshFoldersOn(
    useAtomValue(environmentServerConfigsAtom).get(environmentId),
    project,
    useProducts(),
  );
}

/** Where a new thread in `project` starts: a fresh folder for a Project's, else as T3 Code picks. */
export const newThreadEnvMode = (
  project: FreshFoldersFolder | null | undefined,
  upstream: ThreadEnvMode,
): ThreadEnvMode =>
  project
    ? freshFolderEnvMode(configOf(project.environmentId), project, readProducts(), upstream)
    : upstream;
