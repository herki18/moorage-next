import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { defaultCheckout, inScope, type ProjectScope } from "./scope";

interface SidebarScope {
  readonly projectScopeKeys: string[];
  readonly projectGroups: SidebarProjectSnapshot[];
  readonly scopedProjectKeys: ReadonlySet<string> | null;
}

/** No project filter at all, as T3 Code's thread list starts. */
export const WHOLE_SIDEBAR: SidebarScope = {
  projectScopeKeys: [],
  projectGroups: [],
  scopedProjectKeys: null,
};

/** The groups T3 Code's own project filter can pick from under the Project. */
export function groupsInScope(
  scope: ProjectScope | null,
  groups: ReadonlyArray<SidebarProjectSnapshot>,
): SidebarProjectSnapshot[] {
  return scope === null
    ? [...groups]
    : groups.filter((group) => group.memberProjectRefs.some((ref) => inScope(scope, ref)));
}

/**
 * The group with only the checkouts in scope, so a new thread never starts in another Project's
 * folder or a forgotten one. A group shown by a checkout out of scope is shown by the Project's
 * default among the rest. Only for starting threads: pinning and settings act on the whole group.
 */
export function withMembersInScope(
  scope: ProjectScope | null,
  group: SidebarProjectSnapshot,
): SidebarProjectSnapshot {
  if (scope === null) return group;
  const same = (
    a: { environmentId: string; id: string },
    b: { environmentId: string; id: string },
  ) => a.environmentId === b.environmentId && a.id === b.id;
  const memberProjects = group.memberProjects.filter((member) =>
    inScope(scope, { environmentId: member.environmentId, projectId: member.id }),
  );
  const shown = memberProjects.some((member) => same(member, group));
  // An archived checkout never stands in, and the default may be on another computer.
  const candidates = memberProjects.filter(isPickableProjectMember);
  const kept = shown
    ? undefined
    : defaultCheckout(
        scope.checkouts.filter((checkout) => candidates.some((member) => same(member, checkout))),
        group.environmentId,
        scope.projects,
      );
  const standIn = shown
    ? undefined
    : (candidates.find((member) => kept !== undefined && same(member, kept)) ?? candidates[0]);
  return {
    ...group,
    ...standIn,
    memberProjects,
    memberProjectRefs: group.memberProjectRefs.filter((ref) => inScope(scope, ref)),
  };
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
