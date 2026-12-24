import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MoorageResolvedSkillSet } from "@t3tools/contracts/moorageSkills";

import { useProjects } from "~/state/entities";
import { ALL_SCOPE, findWorkScope, productScope, type ProductEntry } from "../products/data";
import { isCheckoutOf, isInRepository, repositoryKey } from "../products/repository";
import { useProducts } from "../products/store";
import { useResolvedProjectSkills, useSkillsHome } from "./data";

const UNREGISTERED_MOORAGE_PROJECT_SLUG = "__unregistered__";

const MOORAGE_SKILL_PREFIX = "moorage:";
const MOORAGE_SKILL_URI_PREFIX = "moorage://skills/";

export interface ParsedMoorageSkillSource {
  readonly kind: "shared" | "product" | "project";
  readonly slug: string | null;
}

export function resolveMoorageProjectSlugForCheckout(input: {
  readonly products: ReadonlyArray<ProductEntry>;
  readonly folder?: EnvironmentProject | null | undefined;
  readonly repository?: string | null | undefined;
}): string | null {
  const { products, folder, repository } = input;
  const normalizedRepository = repository?.trim() || null;
  const repoKey = normalizedRepository ? repositoryKey(normalizedRepository) : null;
  for (const product of products) {
    for (const project of product.projects) {
      const projectKey = repositoryKey(project.repository);
      if (projectKey === null) continue;
      if (folder && isCheckoutOf(projectKey, folder)) {
        return project.slug;
      }
      if (
        normalizedRepository !== null &&
        ((repoKey !== null && projectKey === repoKey) ||
          isInRepository(projectKey, { repository: normalizedRepository }))
      ) {
        return project.slug;
      }
    }
  }
  return null;
}

export function parseMoorageSkillPath(path: string | null | undefined): string | null {
  if (!path?.startsWith(MOORAGE_SKILL_URI_PREFIX)) return null;
  const rest = path.slice(MOORAGE_SKILL_URI_PREFIX.length);
  const name = rest.split("@")[0]?.trim() ?? "";
  return name.length > 0 ? name : null;
}

export function moorageSkillBareName(name: string): string {
  return name.toLowerCase().startsWith(MOORAGE_SKILL_PREFIX)
    ? name.slice(MOORAGE_SKILL_PREFIX.length)
    : name;
}

export function parseMoorageSkillSource(
  source: string | undefined,
): ParsedMoorageSkillSource | null {
  if (!source?.startsWith(MOORAGE_SKILL_PREFIX)) return null;
  if (source === "moorage:shared") {
    return { kind: "shared", slug: null };
  }
  if (source.startsWith("moorage:product:")) {
    const slug = source.slice("moorage:product:".length).trim();
    return { kind: "product", slug: slug.length > 0 ? slug : null };
  }
  if (source.startsWith("moorage:project:")) {
    const slug = source.slice("moorage:project:".length).trim();
    return { kind: "project", slug: slug.length > 0 ? slug : null };
  }
  return { kind: "shared", slug: null };
}

export function resolveMoorageSkillRouteScope(
  parsed: ParsedMoorageSkillSource,
  products: ReadonlyArray<ProductEntry>,
): string {
  if (parsed.kind === "product" && parsed.slug !== null) {
    const candidate = productScope({ slug: parsed.slug });
    return findWorkScope(products, candidate) ? candidate : ALL_SCOPE;
  }
  if (parsed.kind === "project" && parsed.slug !== null) {
    return findWorkScope(products, parsed.slug) ? parsed.slug : ALL_SCOPE;
  }
  return ALL_SCOPE;
}

export function resolveMoorageSkillScopeName(
  parsed: ParsedMoorageSkillSource,
  products: ReadonlyArray<ProductEntry>,
): string | null {
  if (parsed.kind === "shared" || parsed.slug === null) return null;
  if (parsed.kind === "product") {
    return products.find((product) => product.slug === parsed.slug)?.name ?? parsed.slug;
  }
  for (const product of products) {
    const project = product.projects.find((entry) => entry.slug === parsed.slug);
    if (project) return project.name;
  }
  return parsed.slug;
}

export function useThreadMoorageSkills(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly repository?: string | null | undefined;
}): {
  readonly resolved: MoorageResolvedSkillSet | null;
  readonly loading: boolean;
  readonly projectSlug: string | null;
} {
  const { environmentId, projectId, repository } = input;
  const { keepsSkills } = useSkillsHome();
  const products = useProducts();
  const projects = useProjects();
  const folder =
    projectId === null
      ? null
      : (projects.find(
          (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
        ) ?? null);
  const matchedSlug = keepsSkills
    ? resolveMoorageProjectSlugForCheckout({
        products,
        folder,
        repository,
      })
    : null;
  const querySlug = keepsSkills ? (matchedSlug ?? UNREGISTERED_MOORAGE_PROJECT_SLUG) : null;
  const { resolved, loading } = useResolvedProjectSkills(querySlug);
  return {
    resolved,
    loading,
    projectSlug: matchedSlug,
  };
}
