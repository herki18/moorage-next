import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { codeFolderDestination, codeFolderOf } from "@t3tools/client-runtime/moorage-code-folder";
import { repositoryRemote } from "@t3tools/client-runtime/moorage-repositories";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useSyncExternalStore } from "react";

import type { DraftThreadEnvMode } from "~/composerDraftStore";
import { newProjectId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects } from "~/state/entities";
import { readPrimaryEnvironmentId } from "~/state/environments";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { sourceControlEnvironment } from "~/state/sourceControl";
import type { ProjectEntry } from "./data";
import { checkoutOn, type ProjectScope } from "./scope";
import { claimDefaultCheckout } from "./store";

/** The Projects the open "Start work on" dialog offers, from whichever page or shortcut asked. */
let starting: ReadonlyArray<ProjectEntry> | null = null;
const listeners = new Set<() => void>();

export function setFirstStart(projects: ReadonlyArray<ProjectEntry> | null) {
  starting = projects;
  for (const listener of listeners) listener();
}

export function useFirstStart(): ReadonlyArray<ProjectEntry> | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => starting,
    () => null,
  );
}

/** Setup runs commands on the computer; a session without that right still gets the code. */
export function mayRunCommands(environmentId: EnvironmentId): boolean {
  return (
    readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
    readEnvironmentScope(environmentId, AuthTerminalOperateScope)
  );
}

export type OpenThread = (
  projectRef: ScopedProjectRef,
  options: { readonly envMode: DraftThreadEnvMode },
) => Promise<unknown>;

/** A Project's thread works in its own worktree, unless the checkout is set to work in place. */
function envModeOf(ref: ScopedProjectRef): DraftThreadEnvMode {
  const settings = appAtomRegistry
    .get(environmentServerConfigsAtom)
    .get(ref.environmentId)?.settings;
  if (!settings) return "worktree";
  const project = readProjects().find(
    (entry) => entry.environmentId === ref.environmentId && entry.id === ref.projectId,
  );
  return resolveProjectSettings(settings, ref.projectId, project).settings.defaultThreadEnvMode ===
    "local"
    ? "local"
    : "worktree";
}

/**
 * Gets the code onto the computer, the way Get the code does, and opens a thread in it at once.
 * The server keeps that thread's first message until the clone is done. False when the clone
 * could not start, so the person can choose a folder in the dialog instead.
 */
async function cloneAndOpen(
  project: ProjectEntry,
  environmentId: EnvironmentId,
  open: OpenThread,
): Promise<boolean> {
  const settings = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings;
  const destinationPath = codeFolderDestination(codeFolderOf(settings), project.repository);
  if (destinationPath === null) return false;
  const setup = project.setup.trim();
  const started = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.startProjectClone,
    {
      environmentId,
      input: {
        projectId: newProjectId(),
        title: project.name,
        createdAt: new Date().toISOString(),
        remoteUrl: repositoryRemote(project.repository),
        destinationPath,
        ...(project.branch.trim() ? { branch: project.branch.trim() } : {}),
        // The thread's own worktree runs setup; the checkout is left as cloned.
        ...(mayRunCommands(environmentId) && setup
          ? { setup: { command: setup, inCheckout: false } }
          : {}),
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (started._tag === "Failure") return false;
  const { projectId, cwd } = started.value;
  void claimDefaultCheckout(project.slug, { environmentId, projectId, workspaceRoot: cwd });
  const ref = scopeProjectRef(environmentId, projectId);
  await open(ref, { envMode: envModeOf(ref) });
  return true;
}

/**
 * A new thread under a Project starts in the computer's default checkout of it, or, with none
 * there yet, in one cloned for it. A whole Product with no checkout asks which Project first.
 * True when this took the start over, so no thread starts in another repository instead.
 *
 * `computer` is where the thread goes: the one in view, else the primary one.
 */
export function startInProject(
  scope: ProjectScope | null,
  computer: EnvironmentId | null,
  open: OpenThread,
): boolean {
  if (scope === null) return false;
  const [project] = scope.projects;
  if (project === undefined || scope.projects.length > 1) {
    if (scope.checkouts.length > 0) return false;
    setFirstStart(scope.projects);
    return true;
  }
  startThreadIn(project, scope.checkouts, computer, open);
  return true;
}

/** `checkouts` are the Project's, on any computer. */
export function startThreadIn(
  project: ProjectEntry,
  checkouts: ReadonlyArray<EnvironmentProject>,
  computer: EnvironmentId | null,
  open: OpenThread,
): void {
  const environmentId = computer ?? readPrimaryEnvironmentId();
  if (environmentId === null) return setFirstStart([project]);
  // A checkout still cloning has no repository yet, so it is found by the default kept for it.
  const kept = project.defaultCheckouts?.find((entry) => entry.environmentId === environmentId);
  const keptProject = kept
    ? readProjects().find(
        (entry) => entry.environmentId === environmentId && entry.id === kept.projectId,
      )
    : undefined;
  const checkout = keptProject ?? checkoutOn(environmentId, checkouts, [project]);
  if (checkout) {
    if (!keptProject)
      void claimDefaultCheckout(project.slug, {
        environmentId,
        projectId: checkout.id,
        workspaceRoot: checkout.workspaceRoot,
      });
    const ref = scopeProjectRef(environmentId, checkout.id);
    void open(ref, { envMode: envModeOf(ref) });
    return;
  }
  void cloneAndOpen(project, environmentId, open).then((opened) => {
    if (!opened) setFirstStart([project]);
  });
}
