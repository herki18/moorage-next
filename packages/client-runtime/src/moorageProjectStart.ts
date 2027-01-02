import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { PROJECT_SCRIPT_SCOPES } from "@t3tools/contracts/clientRpcPermissions";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  type CheckoutFailure,
  hasMoorageSetup,
  moorageWorktreeSetup,
  withMoorageWorktreeSetup,
} from "@t3tools/contracts/moorageCheckout";
import {
  isForgottenMoorageCheckout,
  isMoorageCheckoutOf,
  type MoorageDefaultCheckout,
} from "@t3tools/contracts/moorageProducts";
import type {
  ProjectCloneSnapshot,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
} from "@t3tools/contracts/projectClone";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { foldLatinDiacritics } from "@t3tools/shared/path";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as DateTime from "effect/DateTime";
import { msg, type M } from "gt-i18n";

import { scopeProjectRef } from "./environment/scoped.ts";
import { thrownErrorMessage } from "./errors/index.ts";
import { codeFolderDestination, codeFolderOf } from "./moorageCodeFolder.ts";
import { oneRepositorySpelling, repositoryKey, repositoryRemote } from "./moorageRepositories.ts";
import type { ProjectEntry } from "./moorageWorkShapes.ts";
import { selectGroupDefaultProject } from "./state/projectGrouping.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./state/runtime.ts";
import type { EnvironmentProject } from "./state/shell.ts";

/** Whether a folder T3 Code knows is a checkout of `key`, as `isMoorageCheckoutOf` decides. */
export function isCheckoutOf(
  key: string | null,
  folder: Parameters<typeof isMoorageCheckoutOf>[1],
): boolean {
  return isMoorageCheckoutOf(key, folder, oneRepositorySpelling);
}

/** Whether a person took the folder off one of these Projects. */
export function isForgotten(
  projects: ReadonlyArray<ProjectEntry>,
  folder: { readonly environmentId: EnvironmentId; readonly id: ProjectId },
): boolean {
  return projects.some((project) =>
    isForgottenMoorageCheckout(project, {
      environmentId: folder.environmentId,
      projectId: folder.id,
    }),
  );
}

/** The folders that are checkouts of any of these Projects, less those a person forgot. */
export function checkoutsOf(
  projects: ReadonlyArray<ProjectEntry>,
  folders: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  const keys = projects.flatMap((project) => repositoryKey(project.repository) ?? []);
  return folders.filter(
    (folder) => keys.some((key) => isCheckoutOf(key, folder)) && !isForgotten(projects, folder),
  );
}

/** A computer's checkout a new thread starts in: the one the Products server keeps, else the first. */
export function checkoutOn(
  environmentId: EnvironmentId | null,
  checkouts: ReadonlyArray<EnvironmentProject>,
  projects: ReadonlyArray<ProjectEntry>,
): EnvironmentProject | undefined {
  const here = checkouts.filter((checkout) => checkout.environmentId === environmentId);
  const kept = projects.flatMap((project) => project.defaultCheckouts ?? []);
  return (
    here.find((checkout) =>
      kept.some(
        (entry) =>
          entry.environmentId === checkout.environmentId && entry.projectId === checkout.id,
      ),
    ) ?? selectGroupDefaultProject(here)
  );
}

const folderOf = (
  folders: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) => folders.find((entry) => entry.environmentId === environmentId && entry.id === projectId);

/** The Projects with no code on a connected computer, nor on its way to one. */
export const projectsWithoutCode = (
  projects: ReadonlyArray<ProjectEntry>,
  folders: ReadonlyArray<EnvironmentProject>,
) =>
  projects.filter(
    (project) =>
      checkoutsOf([project], folders).length === 0 &&
      !(project.defaultCheckouts ?? []).some(
        (kept) => folderOf(folders, kept.environmentId, kept.projectId) !== undefined,
      ),
  );

/** The Projects a person's search finds, by name, Product or repository. */
export function searchProjects(
  projects: ReadonlyArray<ProjectEntry>,
  text: string,
): ReadonlyArray<ProjectEntry> {
  const fold = (value: string) => foldLatinDiacritics(value).toLowerCase();
  const query = fold(text.trim());
  return projects.filter((project) =>
    [project.name, project.product, project.repository].some((value) =>
      fold(value).includes(query),
    ),
  );
}

/**
 * Whether the app must hold a first message back because of its project's clone. The server keeps
 * one itself only while the clone runs, and only for a thread in a worktree of its own.
 */
export const cloneBlocksSend = (
  clone: Pick<ProjectCloneSnapshot, "phase"> | null,
  inWorktree: boolean,
) => clone !== null && clone.phase !== "done" && !(clone.phase === "running" && inWorktree);

/** Why a computer refused to start a clone, when it is a reason with words of its own. */
export function checkoutFailureOf(error: unknown): CheckoutFailure | undefined {
  return typeof error === "object" && error !== null && "reason" in error
    ? (error.reason as CheckoutFailure | undefined)
    : undefined;
}

export function checkoutFailureText(failure: CheckoutFailure | undefined, resolve: M): string {
  switch (failure) {
    case "no-access":
      return resolve(
        msg(
          "The computer has no access to this repository. Sign in on it with an account that can see the repository, then try again.",
        ),
      );
    case "unreachable":
      return resolve(
        msg("The computer can't reach the repository's host. Check its network, then try again."),
      );
    case "no-space":
      return resolve(
        msg("There isn't enough room on the computer. Free up some space, then try again."),
      );
    case "destination-taken":
      return resolve(
        msg("Something is already in this folder. Choose another folder, then try again."),
      );
    case "existing-checkout":
      return resolve(
        msg("This folder already holds a checkout of this repository. You can use it as it is."),
      );
    default:
      return resolve(msg("The code could not be fetched."));
  }
}

/** What a phone says when a clone did not start: the reason, or else what the computer said. */
export function codeRefusalText(refusal: unknown, resolve: M): string {
  const failure = checkoutFailureOf(refusal);
  const detail = failure === undefined ? thrownErrorMessage(refusal, resolve) : null;
  return [checkoutFailureText(failure, resolve), detail].filter(Boolean).join("\n\n");
}

/** The clone's project, or what the computer said when it did not start. */
type CloneStart = { readonly ref: ScopedProjectRef } | { readonly refusal: unknown };

/** What a folder that becomes a Project's code, or goes by its name, is given. */
export interface CheckoutPatch {
  readonly title?: string;
  readonly scripts?: ReadonlyArray<ProjectScript>;
  readonly defaultThreadEnvMode?: "worktree";
}

/** What an app gives to start Projects: its own state, read when it is needed, and its commands. */
export interface ProjectStartApp {
  readonly folders: () => ReadonlyArray<EnvironmentProject>;
  readonly clonesOn: (environmentId: EnvironmentId) => ReadonlyArray<ProjectCloneSnapshot>;
  readonly settingsOf: (environmentId: EnvironmentId) => ServerSettings | null | undefined;
  readonly hasScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean;
  readonly newProjectId: () => ProjectId;
  readonly startProjectClone: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ProjectCloneStartInput;
  }) => Promise<AtomCommandResult<ProjectCloneStartResult, unknown>>;
  readonly claimDefaultCheckout: (
    project: string,
    checkout: MoorageDefaultCheckout,
    options: { readonly replaces?: ProjectId | undefined; readonly made?: true },
  ) => Promise<MoorageDefaultCheckout | null>;
  /** The folder's t3.json: null when it has none, undefined when that could not be told. */
  readonly projectFile: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => Promise<T3ProjectFile | null | undefined>;
  /** False when the change was not saved. */
  readonly updateProject: (ref: ScopedProjectRef, patch: CheckoutPatch) => Promise<boolean>;
}

/** A folder that becomes a Project's code. */
export type AdoptedCheckout = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "scripts"
>;

/** Whether the folder still goes by its own name, so nobody chose what it is called in the app. */
const hasFolderName = ({ title, workspaceRoot }: AdoptedCheckout) =>
  title === workspaceRoot.split(/[\\/]/).findLast((part) => part !== "");

/** How a Project's code gets onto a computer, the same in every app. */
export function createProjectStart(app: ProjectStartApp) {
  /**
   * Setup is saved as a project script the computer runs, so a session asks for it only when it may
   * save one; without that right it still gets the code, with no setup.
   */
  const maySaveSetup = (environmentId: EnvironmentId) =>
    PROJECT_SCRIPT_SCOPES.every((scope) => app.hasScope(environmentId, scope));

  /**
   * The computer's default checkout that no longer exists there, as a removed clone leaves it, so
   * the next one replaces it. A clone still on its way to this client is not stale.
   */
  function staleDefault(project: ProjectEntry, environmentId: EnvironmentId) {
    const kept = project.defaultCheckouts?.find((entry) => entry.environmentId === environmentId);
    if (kept === undefined || folderOf(app.folders(), environmentId, kept.projectId))
      return undefined;
    return app.clonesOn(environmentId).some((clone) => clone.projectId === kept.projectId)
      ? undefined
      : kept.projectId;
  }

  /**
   * Makes the checkout the computer's default for the Project, replacing one that is gone. `made`
   * is a checkout just made there (a clone or Use it), which also ends the person's choice of none.
   */
  function claimDefault(project: ProjectEntry, checkout: MoorageDefaultCheckout, made?: true) {
    const replaces = staleDefault(project, checkout.environmentId);
    return app.claimDefaultCheckout(project.slug, checkout, {
      replaces,
      ...(made ? { made } : {}),
    });
  }

  /**
   * What a clone of the Project is started with, whichever button starts it. A thread that waits
   * for it runs setup in its own worktree, so the checkout is then left as cloned.
   */
  function projectClone(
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
  const projectCloneFolder = (project: ProjectEntry, environmentId: EnvironmentId) =>
    codeFolderDestination(codeFolderOf(app.settingsOf(environmentId)), project.repository);

  async function startClone(
    project: ProjectEntry,
    environmentId: EnvironmentId,
  ): Promise<CloneStart> {
    const destinationPath = projectCloneFolder(project, environmentId);
    if (destinationPath === null) return { refusal: undefined };
    // Another client's clone of it is joined. The clone's folder is the host's full path, which a
    // `~/` code folder never equals, so the repository tells them apart.
    const key = repositoryKey(project.repository);
    const running = app
      .clonesOn(environmentId)
      .find(
        (clone) =>
          clone.phase === "running" &&
          key !== null &&
          repositoryKey(clone.repository?.url ?? clone.remoteUrl) === key,
      );
    if (running) return { ref: scopeProjectRef(environmentId, running.projectId) };
    const started = await app.startProjectClone({
      environmentId,
      input: {
        ...projectClone(project, environmentId, { setupInCheckout: false }),
        projectId: app.newProjectId(),
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
        destinationPath,
      },
    });
    if (started._tag === "Failure") return { refusal: squashAtomCommandFailure(started) };
    const { cwd, projectId } = started.value;
    await claimDefault(project, { environmentId, projectId, workspaceRoot: cwd }, true);
    return { ref: scopeProjectRef(environmentId, projectId) };
  }

  /** Starts that are cloning a Project onto a computer, so a second click joins the first. */
  const cloning = new Map<string, Promise<CloneStart>>();

  /**
   * Gets the code onto the computer for a thread that waits for it, the way Get the code does. The
   * server keeps the thread's first message until the clone is done.
   */
  function getCode(project: ProjectEntry, environmentId: EnvironmentId): Promise<CloneStart> {
    const key = `${environmentId}:${project.slug}`;
    const clone =
      cloning.get(key) ??
      startClone(project, environmentId).finally(() => {
        cloning.delete(key);
      });
    cloning.set(key, clone);
    return clone;
  }

  /** Whether nobody chose where the folder's new threads work: on it, on its computer or in its t3.json. */
  function choseNoWorkspace(
    { environmentId, id }: Pick<AdoptedCheckout, "environmentId" | "id">,
    file: Pick<T3ProjectFile, "defaultThreadEnvMode"> | null | undefined,
  ): boolean {
    const settings = app.settingsOf(environmentId);
    return (
      settings != null &&
      settings.defaultThreadEnvMode === null &&
      settings.projectSettingsOverrides[id]?.defaultThreadEnvMode === undefined &&
      file?.defaultThreadEnvMode === undefined
    );
  }

  /**
   * Gives a folder that becomes a Project's code what a clone of it gets: the Project's name, its
   * setup for each new worktree, and T3 Code's own Workspace setting at New worktree, which every
   * app and agent reads. What a person or the repository chose stays. False when it was not saved.
   */
  async function adoptCheckout(project: ProjectEntry, checkout: AdoptedCheckout): Promise<boolean> {
    const { environmentId, id } = checkout;
    const file = await app.projectFile(environmentId, checkout.workspaceRoot);
    const settings = app.settingsOf(environmentId);
    if (!settings || file === undefined) return false;
    const scripts = withMoorageWorktreeSetup(
      resolveProjectScripts(settings, checkout),
      moorageWorktreeSetup(file, project.setup),
    );
    // Left whole for an app that may save the setup too, which would not look at it again.
    if (scripts !== null && !maySaveSetup(environmentId)) return false;
    const patch = {
      ...(scripts === null ? {} : { scripts }),
      ...(choseNoWorkspace(checkout, file) ? { defaultThreadEnvMode: "worktree" as const } : {}),
      ...(hasFolderName(checkout) && checkout.title !== project.name
        ? { title: project.name }
        : {}),
    };
    return (
      Object.keys(patch).length === 0 ||
      app.updateProject(scopeProjectRef(environmentId, id), patch)
    );
  }

  /**
   * Makes a checkout found on a computer the Project's there, unless it has one by now. Its settings
   * come first: with a default kept, nobody would look at them again.
   */
  async function adoptFound(project: ProjectEntry, checkout: AdoptedCheckout): Promise<void> {
    if (!(await adoptCheckout(project, checkout))) return;
    await claimDefault(project, {
      environmentId: checkout.environmentId,
      projectId: checkout.id,
      workspaceRoot: checkout.workspaceRoot,
    });
  }

  /** Gives the folder the Project's setup as it is now. False when it was not saved. */
  async function refreshSetup(project: ProjectEntry, checkout: AdoptedCheckout): Promise<boolean> {
    const { environmentId, id } = checkout;
    const file = await app.projectFile(environmentId, checkout.workspaceRoot);
    const settings = app.settingsOf(environmentId);
    if (!settings || file === undefined) return false;
    const scripts = withMoorageWorktreeSetup(
      resolveProjectScripts(settings, checkout),
      moorageWorktreeSetup(file, project.setup),
    );
    return scripts === null || app.updateProject(scopeProjectRef(environmentId, id), { scripts });
  }

  /**
   * The Project's setup each folder was last compared with, until the folder has it. So a folder
   * whose own `t3.json` decides is read once, not at every change of anything.
   */
  const compared = new Map<string, string>();

  /**
   * A Project's setup that changed reaches the folders that have it or start its threads, on each
   * computer as soon as it is connected. Most need no look: what they run is what the Project says.
   */
  function refreshSetups(projects: ReadonlyArray<ProjectEntry>): void {
    const folders = app.folders();
    for (const project of projects) {
      const setup = moorageWorktreeSetup(null, project.setup);
      for (const checkout of checkoutsOf([project], folders)) {
        const { environmentId, id } = checkout;
        const settings = app.settingsOf(environmentId);
        if (!settings || !maySaveSetup(environmentId)) continue;
        const scripts = resolveProjectScripts(settings, checkout);
        const startsThreads = project.defaultCheckouts?.some(
          (kept) => kept.environmentId === environmentId && kept.projectId === id,
        );
        if (!startsThreads && !hasMoorageSetup(scripts)) continue;
        const folder = JSON.stringify([environmentId, id]);
        if (withMoorageWorktreeSetup(scripts, setup) === null) {
          compared.delete(folder);
          continue;
        }
        if (compared.get(folder) === project.setup) continue;
        compared.set(folder, project.setup);
        void refreshSetup(project, checkout).then((saved) => {
          // Its computer may have gone away meanwhile.
          if (!saved && compared.get(folder) === project.setup) compared.delete(folder);
        });
      }
    }
  }

  /** Folders already asked for, so each is once while the app is open. */
  const looked = new Set<string>();

  /**
   * Folders that were on a computer before the Project was, such as a person's own clone, become the
   * Project's as soon as both are known. Their new threads then get a worktree each in every app,
   * and no agent has a reason to switch the branch of the folder itself. Those that are its already
   * get its setup when that changed.
   */
  function adoptFoundCheckouts(projects: ReadonlyArray<ProjectEntry>): void {
    refreshSetups(projects);
    const folders = app.folders();
    for (const project of projects) {
      const checkouts = checkoutsOf([project], folders);
      for (const environmentId of new Set(checkouts.map((entry) => entry.environmentId))) {
        const key = `${environmentId}:${project.slug}`;
        if (
          looked.has(key) ||
          !app.settingsOf(environmentId) ||
          project.noDefaultOn?.includes(environmentId) ||
          project.defaultCheckouts?.some((kept) => kept.environmentId === environmentId)
        )
          continue;
        const checkout = checkoutOn(environmentId, checkouts, [project]);
        if (checkout === undefined) continue;
        looked.add(key);
        void adoptFound(project, checkout);
      }
    }
  }

  /** A Project's folders take its new name, except one a person named. */
  async function renameCheckouts(project: ProjectEntry, name: string): Promise<void> {
    await Promise.all(
      checkoutsOf([project], app.folders())
        .filter((checkout) => checkout.title === project.name || hasFolderName(checkout))
        .map(({ environmentId, id }) =>
          app.updateProject(scopeProjectRef(environmentId, id), { title: name }),
        ),
    );
  }

  return {
    maySaveSetup,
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
  };
}
