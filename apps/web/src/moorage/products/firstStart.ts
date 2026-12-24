import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { codeFolderDestination, codeFolderOf } from "@t3tools/client-runtime/moorage-code-folder";
import { repositoryKey, repositoryRemote } from "@t3tools/client-runtime/moorage-repositories";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_SCRIPT_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { moorageWorktreeSetup, withMoorageWorktreeSetup } from "@t3tools/contracts/moorageCheckout";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { useSyncExternalStore } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import type { DraftThreadEnvMode } from "~/composerDraftStore";
import { readNewThreadProjectRef } from "~/lib/newThreadProject";
import { readT3ProjectFile } from "~/lib/t3ProjectFileDefaults";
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
import {
  checkoutOn,
  checkoutsOf,
  defaultCheckout,
  isCodeOf,
  isForgotten,
  type ProjectScope,
  readProjectOfFolder,
} from "./scope";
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

/**
 * Setup is saved as a project script the computer runs, so a session asks for it only when it may
 * save one; without that right it still gets the code, with no setup.
 */
export function maySaveSetup(environmentId: EnvironmentId): boolean {
  return PROJECT_SCRIPT_SCOPES.every((scope) => readEnvironmentScope(environmentId, scope));
}

/** Starts that are cloning a Project onto a computer, so a second click joins the first. */
const cloning = new Map<string, Promise<CloneStart>>();

/** The clone's project, or what the computer said when it did not start. */
type CloneStart = { readonly ref: ScopedProjectRef } | { readonly refusal: unknown };

const projectOn = (environmentId: EnvironmentId, projectId: ProjectId) =>
  readProjects().find((entry) => entry.environmentId === environmentId && entry.id === projectId);

const settingsOf = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings;

type AdoptedCheckout = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "workspaceRoot" | "scripts"
>;

const clonesOn = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentProjectClonesAtom(environmentId));

/**
 * The computer's default checkout that no longer exists there, as a removed clone leaves it, so
 * the next one replaces it. A clone still on its way to this client is not stale.
 */
function staleDefault(project: ProjectEntry, environmentId: EnvironmentId): ProjectId | undefined {
  const kept = project.defaultCheckouts?.find((entry) => entry.environmentId === environmentId);
  if (kept === undefined || projectOn(environmentId, kept.projectId)) return undefined;
  if (clonesOn(environmentId).some((clone) => clone.projectId === kept.projectId)) return undefined;
  return kept.projectId;
}

/**
 * Makes the checkout the computer's default for the Project, replacing one that is gone. `made`
 * is a checkout just made there (a clone or Use it), which also ends the person's choice of none.
 */
export function claimDefault(
  project: ProjectEntry,
  checkout: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
  },
  made?: true,
) {
  const replaces = staleDefault(project, checkout.environmentId);
  return claimDefaultCheckout(project.slug, checkout, { replaces, ...(made ? { made } : {}) });
}

/**
 * The scripts of a checkout a Project adopts, with its setup for each new worktree in: the
 * repository's own t3.json setup when it has one, otherwise the Project's setup command. Null when
 * that changes nothing; the person's own setup stays.
 */
async function worktreeScriptsOf(
  checkout: AdoptedCheckout,
  command: string,
): Promise<ReadonlyArray<ProjectScript> | null> {
  const { environmentId } = checkout;
  const settings = settingsOf(environmentId);
  if (!settings || !maySaveSetup(environmentId)) return null;
  return withMoorageWorktreeSetup(
    resolveProjectScripts(settings, checkout),
    moorageWorktreeSetup(await readT3ProjectFile(environmentId, checkout.workspaceRoot), command),
  );
}

/** Whether nobody chose where the folder's new threads work, on it or on its computer. */
function choseNoWorkspace(checkout: Pick<AdoptedCheckout, "environmentId" | "id">): boolean {
  const settings = settingsOf(checkout.environmentId);
  return (
    settings !== undefined &&
    settings.defaultThreadEnvMode === null &&
    settings.projectSettingsOverrides[checkout.id]?.defaultThreadEnvMode === undefined
  );
}

/**
 * Gives a folder that becomes a Project's code what a clone of it gets: its setup for each new
 * worktree, and T3 Code's own Workspace setting at New worktree, which every app and agent reads.
 */
export async function adoptCheckout(project: ProjectEntry, checkout: AdoptedCheckout) {
  const scripts = await worktreeScriptsOf(checkout, project.setup);
  const input = {
    ...(scripts === null ? {} : { scripts }),
    ...(choseNoWorkspace(checkout) ? { defaultThreadEnvMode: "worktree" as const } : {}),
  };
  if (Object.keys(input).length === 0) return;
  await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.update,
    { environmentId: checkout.environmentId, input: { projectId: checkout.id, ...input } },
    { reportFailure: false, reportDefect: false },
  );
}

/** Makes a checkout found on a computer the Project's there, unless it has one by now. */
export async function adoptFound(project: ProjectEntry, checkout: EnvironmentProject) {
  const claimed = await claimDefault(project, {
    environmentId: checkout.environmentId,
    projectId: checkout.id,
    workspaceRoot: checkout.workspaceRoot,
  });
  if (claimed?.projectId === checkout.id) await adoptCheckout(project, checkout);
}

/**
 * What a clone of the Project is started with, whichever button starts it. A thread that waits for
 * it runs setup in its own worktree, so the checkout is then left as cloned.
 */
export function projectClone(
  project: ProjectEntry,
  environmentId: EnvironmentId,
  options: { readonly setupInCheckout: boolean },
) {
  const branch = project.branch.trim();
  const command = project.setup.trim();
  return {
    title: project.name,
    remoteUrl: repositoryRemote(project.repository),
    ...(branch ? { branch } : {}),
    defaultThreadEnvMode: "worktree" as const,
    // Setup is saved as a project script; a session without that right still gets the code.
    ...(maySaveSetup(environmentId)
      ? {
          setup: {
            ...(command ? { command } : {}),
            ...(options.setupInCheckout ? {} : { inCheckout: false }),
          },
        }
      : {}),
  };
}

/** Where the Project's code goes on the computer. Null when its repository names no folder. */
export function projectCloneFolder(project: ProjectEntry, environmentId: EnvironmentId) {
  return codeFolderDestination(codeFolderOf(settingsOf(environmentId)), project.repository);
}

/**
 * Gets the code onto the computer, the way Get the code does. The server keeps a thread's first
 * message until the clone is done.
 */
async function startClone(
  project: ProjectEntry,
  environmentId: EnvironmentId,
): Promise<CloneStart> {
  const destinationPath = projectCloneFolder(project, environmentId);
  if (destinationPath === null) return { refusal: undefined };
  // Another client's clone of it is joined. The clone's folder is the host's full path, which a
  // `~/` code folder never equals, so the repository tells them apart.
  const key = repositoryKey(project.repository);
  const running = clonesOn(environmentId).find(
    (clone) =>
      clone.phase === "running" &&
      key !== null &&
      repositoryKey(clone.repository?.url ?? clone.remoteUrl) === key,
  );
  if (running) return { ref: scopeProjectRef(environmentId, running.projectId) };
  const started = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.startProjectClone,
    {
      environmentId,
      input: {
        ...projectClone(project, environmentId, { setupInCheckout: false }),
        projectId: newProjectId(),
        createdAt: new Date().toISOString(),
        destinationPath,
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (started._tag === "Failure") return { refusal: squashAtomCommandFailure(started) };
  const { cwd, projectId } = started.value;
  await claimDefault(project, { environmentId, projectId, workspaceRoot: cwd }, true);
  return { ref: scopeProjectRef(environmentId, projectId) };
}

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
  projects.filter(
    (project) =>
      checkoutsOf([project], readProjects()).length === 0 &&
      !(project.defaultCheckouts ?? []).some(
        (kept) => projectOn(kept.environmentId, kept.projectId) !== undefined,
      ),
  );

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
    const inWorktree = choseNoWorkspace(checkout);
    void adoptFound(project, checkout);
    return void open(
      scopeProjectRef(environmentId, checkout.id),
      inWorktree ? { envMode: "worktree" } : undefined,
    );
  }
  const key = `${environmentId}:${project.slug}`;
  const clone =
    cloning.get(key) ??
    startClone(project, environmentId).finally(() => {
      cloning.delete(key);
    });
  cloning.set(key, clone);
  void clone.then((started) =>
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
