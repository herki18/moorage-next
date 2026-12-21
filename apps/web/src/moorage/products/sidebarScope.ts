import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { groupsInScope, inScope, type ProjectScope } from "./scope";

interface SidebarScope {
  readonly projectScopeKeys: string[];
  readonly projectGroups: SidebarProjectSnapshot[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
}

/**
 * T3 Code's thread filter narrowed to the breadcrumb's Project: its own choice counts within the
 * Project, and one that names only other projects is left alone until the scope is All again.
 */
export function narrowSidebarScope(
  scope: ProjectScope | null,
  chosen: SidebarScope,
  groups: ReadonlyArray<SidebarProjectSnapshot>,
): SidebarScope {
  if (scope === null) return chosen;
  const picked = groupsInScope(scope, chosen.projectGroups);
  const projectGroups = picked.length > 0 ? picked : groupsInScope(scope, groups);
  return {
    projectScopeKeys: picked.map((group) => group.projectKey),
    projectGroups,
    scopedProjectKeys: new Set(
      projectGroups.flatMap((group) =>
        group.memberProjectRefs
          .filter((ref) => inScope(scope, ref))
          .map((ref) => `${ref.environmentId}:${ref.projectId}`),
      ),
    ),
  };
}
