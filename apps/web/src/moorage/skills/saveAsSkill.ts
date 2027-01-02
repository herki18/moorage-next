import { checkoutsOf } from "@t3tools/client-runtime/moorage-project-start";
import {
  threadTakesSaveRequest,
  withSaveAsSkillPrompt,
} from "@t3tools/client-runtime/moorage-skills";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject } from "~/state/entities";
import { ALL_SCOPE } from "../products/data";
import { findScope, skillsServerAtom } from "../products/store";

/**
 * Whether the thread's agent can suggest a skill: only the server that keeps skills takes
 * suggestions, and only from a Project. Worked out here, since a menu can't wait for `forThread`.
 */
export function canSaveAsSkill(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId"> &
    Parameters<typeof threadTakesSaveRequest>[0],
): boolean {
  if (!threadTakesSaveRequest(thread)) return false;
  if (appAtomRegistry.get(skillsServerAtom) !== thread.environmentId) return false;
  const folder = readProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const projects = findScope(ALL_SCOPE)?.projects ?? [];
  return folder !== null && checkoutsOf(projects, [folder]).length > 0;
}

/** Puts the request in the thread's message box, for the person to read and send. */
export function askToSaveAsSkill(threadRef: ScopedThreadRef): void {
  const { getComposerDraft, setPrompt } = useComposerDraftStore.getState();
  setPrompt(threadRef, withSaveAsSkillPrompt(getComposerDraft(threadRef)?.prompt ?? ""));
}
