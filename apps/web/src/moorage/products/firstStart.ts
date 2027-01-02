import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  checkoutOn,
  checkoutsOf,
  createProjectStart,
  isForgotten,
  projectsWithoutCode as projectsWithoutCodeIn,
} from "@t3tools/client-runtime/moorage-project-start";
import { readT3ProjectFile } from "@t3tools/client-runtime/state/moorage-project-start";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { useSyncExternalStore } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import type { DraftThreadEnvMode } from "~/composerDraftStore";
import { readNewThreadProjectRef } from "~/lib/newThreadProject";
import { peekT3ProjectFile } from "~/lib/t3ProjectFileDefaults";
import { newProjectId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects } from "~/state/entities";
import { readPrimaryEnvironmentId } from "~/state/environments";
import { environmentProjectClonesAtom } from "~/state/projectClones";
import { projectEnvironment } from "~/state/projects";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { sourceControlEnvironment } from "~/state/sourceControl";
import type { ProjectEntry } from "./data";
import { defaultCheckout, isCodeOf, type ProjectScope, readProjectOfFolder } from "./scope";
import { claimDefaultCheckout } from "./store";

export type OpenThread = (
  projectRef: ScopedProjectRef,
  options?: { readonly envMode: DraftThreadEnvMode },
) => Promise<unknown>;

/** What the open "Get the code" dialog is for, from whichever page or shortcut asked. */
export interface FirstStart {
  readonly projects: ReadonlyArray<ProjectEntry>;
  /** By default the primary one. */
  readonly computer?: EnvironmentId;
  /** A new thread waits for the code, and opens once it is on its way. */
  readonly open?: OpenThread;
  /** What the computer said when the code was asked for without a dialog. */
  readonly refusal?: unknown;
}

let starting: FirstStart | null = null;
const listeners = new Set<() => void>();

export function setFirstStart(next: FirstStart | null) {
  starting = next;
  for (const listener of listeners) listener();
}

export function useFirstStart(): FirstStart | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => starting,
    () => null,
  );
}

const projectOn = (environmentId: EnvironmentId, projectId: ProjectId) =>
  readProjects().find((entry) => entry.environmentId === environmentId && entry.id === projectId);

const QUIET = { reportFailure: false, reportDefect: false };

const settingsOf = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings;

const {
  staleDefault,
  claimDefault,
  projectClone,
  projectCloneFolder,
  getCode,
  choseNoWorkspace,
  adoptCheckout,
  adoptFound,
  adoptFoundCheckouts,
  renameCheckouts,
} = createProjectStart({
  folders: readProjects,
  clonesOn: (environmentId) => appAtomRegistry.get(environmentProjectClonesAtom(environmentId)),
  settingsOf,
  hasScope: readEnvironmentScope,
  newProjectId,
  startProjectClone: (target) =>
    runAtomCommand(appAtomRegistry, sourceControlEnvironment.startProjectClone, target, QUIET),
  claimDefaultCheckout,
  projectFile: (environmentId, workspaceRoot) =>
    readT3ProjectFile(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, workspaceRoot, T3_PROJECT_FILE_NAME),
    ),
  updateProject: async ({ environmentId, projectId }, patch) =>
    (
      await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.update,
        { environmentId, input: { projectId, ...patch } },
        QUIET,
      )
    )._tag === "Success",
});
export {
  adoptCheckout,
  adoptFoundCheckouts,
  claimDefault,
  projectClone,
  projectCloneFolder,
  renameCheckouts,
};

/** The Project a new thread goes to without asking: the scope's only one, or the one in view. */
export function projectToStart(
  scope: ProjectScope | null,
  viewed: ScopedProjectRef | null | undefined,
): ProjectEntry | undefined {
  if (scope === null) return undefined;
  if (scope.projects.length === 1) return scope.projects[0];
  return viewed ? scope.projects.find((project) => isCodeOf(project, viewed)) : undefined;
}

/** The Projects with no code on a connected computer, nor on its way to one. */
export const projectsWithoutCode = (projects: ReadonlyArray<ProjectEntry>) =>
  projectsWithoutCodeIn(projects, readProjects());

/**
 * A new thread under a Product or Project starts in the Project itself, never in a folder that
 * only happens to be in view. A Product with several asks which one, unless one is in view. True
 * when this took the start over; false under All, where T3 Code's own rules stand.
 */
export function startInProject(
  scope: ProjectScope | null,
  viewed: ScopedProjectRef | null | undefined,
  open: OpenThread,
): boolean {
  if (scope === null || scope.projects.length === 0) return false;
  const project = projectToStart(scope, viewed);
  if (project === undefined) openCommandPalette({ open: "new-thread-in" });
  else
    startThreadIn(project, viewed && isCodeOf(project, viewed) ? viewed.environmentId : null, open);
  return true;
}

/** A new thread in a folder the person pointed at: a Project's starts as that Project's do. */
export function startInFolder(ref: ScopedProjectRef, open: OpenThread): void {
  const project = readProjectOfFolder(ref);
  if (project === undefined) void open(ref);
  else startThreadIn(project, ref.environmentId, open);
}

/**
 * A new thread starts in the computer's default checkout of the Project, or, with none there, in
 * one cloned for it. Without a `computer` it goes where the code already is, as T3 Code chooses
 * among several, and to the primary one when it is nowhere yet.
 */
export function startThreadIn(
  project: ProjectEntry,
  computer: EnvironmentId | null,
  open: OpenThread,
): void {
  const checkouts = checkoutsOf([project], readProjects());
  const primary = readPrimaryEnvironmentId();
  const present = defaultCheckout(checkouts, primary, [project]);
  const chosen =
    present && readNewThreadProjectRef(scopeProjectRef(present.environmentId, present.id));
  const environmentId =
    computer ??
    (chosen && isCodeOf(project, chosen) ? chosen.environmentId : present?.environmentId) ??
    project.defaultCheckouts?.find((kept) => projectOn(kept.environmentId, kept.projectId))
      ?.environmentId ??
    primary;
  if (environmentId === null) return setFirstStart({ projects: [project], open });
  // Where the thread starts is decided as for any new thread in that checkout.
  const openIn = (projectId: ProjectId) => void open(scopeProjectRef(environmentId, projectId));
  // A checkout still cloning has no repository yet, so it is found by the default kept for it.
  const kept = project.defaultCheckouts?.find((entry) => entry.environmentId === environmentId);
  if (
    kept &&
    staleDefault(project, environmentId) === undefined &&
    !isForgotten([project], { environmentId, id: kept.projectId })
  )
    return openIn(kept.projectId);
  const checkout = checkoutOn(environmentId, checkouts, [project]);
  if (checkout) {
    // The person chose no default here: the thread starts in a checkout without making it one.
    if (project.noDefaultOn?.includes(environmentId)) return openIn(checkout.id);
    // Read before it is saved, which this thread does not wait for.
    const inWorktree = choseNoWorkspace(
      checkout,
      peekT3ProjectFile(environmentId, checkout.workspaceRoot),
    );
    void adoptFound(project, checkout);
    return void open(
      scopeProjectRef(environmentId, checkout.id),
      inWorktree ? { envMode: "worktree" } : undefined,
    );
  }
  void getCode(project, environmentId).then((started) =>
    "ref" in started
      ? // The server holds a first message until the clone is done only for a worktree.
        void open(started.ref, { envMode: "worktree" })
      : setFirstStart({
          projects: [project],
          computer: environmentId,
          open,
          refusal: started.refusal,
        }),
  );
}
