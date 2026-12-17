import { freshFolderEnvMode } from "@t3tools/client-runtime/moorage-fresh-folders";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { codeFolderDestination, codeFolderOf } from "@t3tools/client-runtime/moorage-code-folder";
import { repositoryKey, repositoryRemote } from "@t3tools/client-runtime/moorage-repositories";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  moorageWorktreeSetup,
  PROJECT_SCRIPT_SCOPES,
  type ProjectId,
  type ProjectScript,
  type ScopedProjectRef,
  withMoorageWorktreeSetup,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useSyncExternalStore } from "react";

import type { DraftThreadEnvMode } from "~/composerDraftStore";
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
import { checkoutOn, isForgotten, type ProjectScope } from "./scope";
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

/**
 * Setup is saved as a project script the computer runs, so a session asks for it only when it may
 * save one; without that right it still gets the code, with no setup.
 */
export function maySaveSetup(environmentId: EnvironmentId): boolean {
  return PROJECT_SCRIPT_SCOPES.every((scope) => readEnvironmentScope(environmentId, scope));
}

export type OpenThread = (
  projectRef: ScopedProjectRef,
  options: { readonly envMode: DraftThreadEnvMode },
) => Promise<unknown>;

/**
 * A Project's thread starts in a fresh folder where its computer makes them, unless a default
 * workspace was chosen; elsewhere where T3 Code would start it.
 */
function envModeOf(ref: ScopedProjectRef): DraftThreadEnvMode {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId);
  const project = readProjects().find(
    (entry) => entry.environmentId === ref.environmentId && entry.id === ref.projectId,
  );
  const configured = config
    ? resolveProjectSettings(config.settings, ref.projectId, project).settings.defaultThreadEnvMode
    : null;
  return freshFolderEnvMode(config, project, configured ?? "local");
}

/** Starts that are cloning a Project onto a computer, so a second click joins the first. */
const cloning = new Map<string, Promise<ScopedProjectRef | null>>();

const projectOn = (environmentId: EnvironmentId, projectId: ProjectId) =>
  readProjects().find((entry) => entry.environmentId === environmentId && entry.id === projectId);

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
export async function worktreeScriptsOf(
  environmentId: EnvironmentId,
  checkout: { readonly id: ProjectId; readonly scripts: ReadonlyArray<ProjectScript> },
  workspaceRoot: string,
  command: string,
): Promise<ReadonlyArray<ProjectScript> | null> {
  const settings = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings;
  if (!settings || !maySaveSetup(environmentId)) return null;
  return withMoorageWorktreeSetup(
    resolveProjectScripts(settings, checkout),
    moorageWorktreeSetup(await readT3ProjectFile(environmentId, workspaceRoot), command),
  );
}

async function giveWorktreeSetup(project: ProjectEntry, checkout: EnvironmentProject) {
  const scripts = await worktreeScriptsOf(
    checkout.environmentId,
    checkout,
    checkout.workspaceRoot,
    project.setup,
  );
  if (scripts === null) return;
  await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.update,
    { environmentId: checkout.environmentId, input: { projectId: checkout.id, scripts } },
    { reportFailure: false, reportDefect: false },
  );
}

/**
 * Gets the code onto the computer, the way Get the code does. The server keeps a thread's first
 * message until the clone is done. Null when the clone could not start, so the person can choose
 * a folder in the dialog instead.
 */
async function startClone(
  project: ProjectEntry,
  environmentId: EnvironmentId,
): Promise<ScopedProjectRef | null> {
  const settings = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings;
  const destinationPath = codeFolderDestination(codeFolderOf(settings), project.repository);
  if (destinationPath === null) return null;
  // Another client's clone of it is joined. The clone's folder is the host's full path, which a
  // `~/` code folder never equals, so the repository tells them apart.
  const key = repositoryKey(project.repository);
  const running = clonesOn(environmentId).find(
    (clone) =>
      clone.phase === "running" &&
      key !== null &&
      repositoryKey(clone.repository?.url ?? clone.remoteUrl) === key,
  );
  if (running) return scopeProjectRef(environmentId, running.projectId);
  const setup = project.setup.trim();
  const projectId = newProjectId();
  const started = await runAtomCommand(
    appAtomRegistry,
    sourceControlEnvironment.startProjectClone,
    {
      environmentId,
      input: {
        projectId,
        title: project.name,
        createdAt: new Date().toISOString(),
        remoteUrl: repositoryRemote(project.repository),
        destinationPath,
        ...(project.branch.trim() ? { branch: project.branch.trim() } : {}),
        // The thread's own worktree runs setup; the checkout is left as cloned.
        ...(maySaveSetup(environmentId)
          ? { setup: { ...(setup ? { command: setup } : {}), inCheckout: false } }
          : {}),
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (started._tag === "Failure") return null;
  const { cwd } = started.value;
  const ref = scopeProjectRef(environmentId, started.value.projectId);
  await claimDefault(
    project,
    { environmentId, projectId: ref.projectId, workspaceRoot: cwd },
    true,
  );
  return ref;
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
  if (!startsInProject(scope)) return false;
  const [project] = scope.projects;
  if (project === undefined || scope.projects.length > 1) {
    setFirstStart(scope.projects);
    return true;
  }
  startThreadIn(project, scope.checkouts, computer, open);
  return true;
}

/**
 * Whether `startInProject` takes a new thread in `scope`: one Project, or several with no code
 * anywhere yet. A Product whose Projects have checkouts starts in the one in view instead.
 */
export function startsInProject(scope: ProjectScope | null): scope is ProjectScope {
  if (scope === null || scope.projects.length === 0) return false;
  return scope.projects.length === 1 || scope.checkouts.length === 0;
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
  const openIn = (ref: ScopedProjectRef) => void open(ref, { envMode: envModeOf(ref) });
  // A checkout still cloning has no repository yet, so it is found by the default kept for it.
  const kept = project.defaultCheckouts?.find((entry) => entry.environmentId === environmentId);
  if (
    kept &&
    staleDefault(project, environmentId) === undefined &&
    !isForgotten([project], { environmentId, id: kept.projectId })
  )
    return openIn(scopeProjectRef(environmentId, kept.projectId));
  const checkout = checkoutOn(environmentId, checkouts, [project]);
  if (checkout) {
    // The person chose no default here: the thread starts in a checkout without making it one.
    if (project.noDefaultOn?.includes(environmentId))
      return openIn(scopeProjectRef(environmentId, checkout.id));
    // A checkout found or kept by another client gets the Project's setup, as a clone does.
    void claimDefault(project, {
      environmentId,
      projectId: checkout.id,
      workspaceRoot: checkout.workspaceRoot,
    }).then((claimed) => {
      if (claimed?.projectId === checkout.id) void giveWorktreeSetup(project, checkout);
    });
    return openIn(scopeProjectRef(environmentId, checkout.id));
  }
  const key = `${environmentId}:${project.slug}`;
  const clone =
    cloning.get(key) ??
    startClone(project, environmentId).finally(() => {
      cloning.delete(key);
    });
  cloning.set(key, clone);
  void clone.then((ref) => (ref === null ? setFirstStart([project]) : openIn(ref)));
}
