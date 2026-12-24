import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { repositoryKey } from "../products/repository.ts";

export interface ResolvedMoorageProject {
  readonly projectSlug: string;
  readonly productSlug: string;
}

/**
 * Matches a T3 project workspace root against Moorage's registered Products & Projects using the
 * same canonical repository key grouping as ArtifactOrigin and WorkBranchMerges.
 */
export const resolveMoorageProjectForWorkspaceRoot = Effect.fn(
  "MoorageSkills.resolveProjectForWorkspaceRoot",
)(function* (workspaceRoot: string | null | undefined) {
  if (!workspaceRoot) return null;
  const productsOption = yield* Effect.serviceOption(ProductStore.ProductStore);
  const resolverOption = yield* Effect.serviceOption(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  );
  if (Option.isNone(productsOption) || Option.isNone(resolverOption)) return null;

  const identity = yield* resolverOption.value
    .resolve(workspaceRoot)
    .pipe(Effect.orElseSucceed(() => null));
  if (identity === null) return null;
  const key = repositoryGroupingKeyOf(identity).toLowerCase();

  const list = yield* productsOption.value.list.pipe(
    Effect.orElseSucceed(() => ({ products: [], revision: 0 })),
  );
  for (const product of list.products) {
    for (const project of product.projects) {
      if (repositoryKey(project.repository)?.toLowerCase() === key) {
        return {
          projectSlug: project.slug,
          productSlug: product.slug,
        } satisfies ResolvedMoorageProject;
      }
    }
  }
  return null;
});
