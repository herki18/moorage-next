import { useAtomValue } from "@effect/atom-react";
import { freshFoldersOn } from "@t3tools/client-runtime/moorage-fresh-folders";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentServerConfigsAtom } from "~/state/server";

/** Whether new threads of the project start in a fresh folder on that computer. */
export function readFreshFoldersOn(environmentId: EnvironmentId, projectId: ProjectId | null) {
  return freshFoldersOn(
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
    projectId,
  );
}

export function useFreshFoldersOn(environmentId: EnvironmentId, projectId: ProjectId | null) {
  return freshFoldersOn(useAtomValue(environmentServerConfigsAtom).get(environmentId), projectId);
}
