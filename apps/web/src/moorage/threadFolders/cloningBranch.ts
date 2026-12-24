import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { useProjectClone } from "~/state/projectClones";
import { repositoryKey } from "../products/repository";
import { allProjects, useProducts } from "../products/store";

/**
 * The branch a new thread will start from while its Project's code downloads. Until the folder's own
 * branches are listed, the Project whose repository it is says which.
 */
export function useCloningBranch(ref: ScopedProjectRef | null): string | null {
  const clone = useProjectClone(ref);
  const products = useProducts();
  const key = clone === null ? null : repositoryKey(clone.remoteUrl);
  if (key === null) return null;
  return (
    allProjects(products).find((project) => repositoryKey(project.repository) === key)?.branch ||
    null
  );
}
