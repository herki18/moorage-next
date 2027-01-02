import {
  codeFolderBelow,
  codeFolderSetting,
  isCodeFolderRefusal,
} from "@t3tools/contracts/moorageCheckout";
import { cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";
import { msg, type M } from "gt-i18n";

import { getAddProjectInitialQuery, getCloneDestinationPath } from "./operations/projects.ts";
import { repositoryRemote } from "./moorageRepositories.ts";

/** The two per-computer settings T3 Code already keeps, as each computer's config sends them. */
export interface CodeFolderSettings {
  readonly addProjectBaseDirectory: string;
  readonly ghqCloneLayout: boolean;
  /** The computer's one folder for agents, which gives the default. */
  readonly agentFolder?: string | undefined;
}

export interface CodeFolder {
  /** A browse-ready folder: `~/code/`, `/mnt/devdisk/code/`, `D:\code\`. */
  readonly folder: string;
  /** Clones go to `<host>/<owner>/<name>` below the folder. */
  readonly hostFolders: boolean;
  /** Nothing is set on the computer, so the folder and layout are Moorage's defaults. */
  readonly isDefault: boolean;
}

/**
 * A computer's code folder. The stored setting stays empty so T3 Code's own Add Project is
 * unchanged; an empty one means the default with host folders, never the bare home folder.
 */
export function codeFolderOf(settings: CodeFolderSettings | null | undefined): CodeFolder {
  const setting = codeFolderSetting(settings);
  return { ...setting, folder: getAddProjectInitialQuery(setting.folder) };
}

/**
 * Where a Project's repository is cloned on a computer, e.g. `~/code/github.com/owner/name`.
 * The repository may be written without `https://`. Null when it names no repository.
 */
export function codeFolderDestination(codeFolder: CodeFolder, repository: string): string | null {
  const below = codeFolderBelow(
    cloneUrlRepositoryPath(repositoryRemote(repository)),
    codeFolder.hostFolders,
  );
  return below === null ? null : getCloneDestinationPath(codeFolder.folder, below);
}

/**
 * Settings patch for a new code folder path. Leaving the default state persists the shown
 * `hostFolders` flag (`true`) so picking a folder keeps host/owner/name clones on. `current` is
 * null while the folder is not known yet.
 */
export function codeFolderPatchForPath(
  current: CodeFolder | null,
  nextPath: string,
): { readonly addProjectBaseDirectory: string; readonly ghqCloneLayout?: boolean } {
  const trimmed = nextPath.trim();
  if (trimmed.length === 0) {
    return { addProjectBaseDirectory: "", ghqCloneLayout: false };
  }
  return current?.isDefault
    ? { addProjectBaseDirectory: trimmed, ghqCloneLayout: current.hostFolders }
    : { addProjectBaseDirectory: trimmed };
}

/**
 * Settings patch for toggling host/owner/name folders. When the computer is still on the
 * empty default, also writes the default code folder so the toggle takes effect.
 */
export function codeFolderPatchForHostFolders(
  current: CodeFolder,
  hostFolders: boolean,
): { readonly addProjectBaseDirectory?: string; readonly ghqCloneLayout: boolean } {
  return current.isDefault
    ? {
        addProjectBaseDirectory: current.folder.replace(/[\\/]+$/, ""),
        ghqCloneLayout: hostFolders,
      }
    : { ghqCloneLayout: hostFolders };
}

/**
 * Turns host/owner/name folders on or off for everything a settings page selects. Computers on the
 * default need their folder written too, so not every one of them gets the same patch.
 */
export async function writeHostFolders<Target extends { readonly settings: CodeFolderSettings }>(
  page: {
    readonly availability: (keys: ReadonlyArray<string>) => {
      readonly targets: ReadonlyArray<Target>;
    };
    readonly write: (
      patch: ReturnType<typeof codeFolderPatchForHostFolders>,
      among: ReadonlyArray<Target>,
    ) => Promise<boolean>;
  },
  hostFolders: boolean,
): Promise<boolean> {
  const byPatch = new Map<string, Array<Target>>();
  for (const target of page.availability(["ghqCloneLayout"]).targets) {
    const current = codeFolderOf(target.settings);
    if (current.hostFolders === hostFolders) continue;
    const patch = JSON.stringify(codeFolderPatchForHostFolders(current, hostFolders));
    byPatch.set(patch, [...(byPatch.get(patch) ?? []), target]);
  }
  for (const [patch, targets] of byPatch) {
    if (!(await page.write(JSON.parse(patch), targets))) return false;
  }
  return true;
}

/** Why a computer refused a code folder, in the reader's language; null for any other failure. */
export function codeFolderRefusalText(error: unknown, resolve: M): string | null {
  if (typeof error !== "object" || error === null) return null;
  const { operation, path } = error as { operation?: unknown; path?: unknown };
  if (typeof operation !== "string" || !isCodeFolderRefusal(operation)) return null;
  const folder = typeof path === "string" ? path : "";
  switch (operation) {
    case "code-folder-not-absolute":
      return resolve(msg`The code folder must be a full path or start with ~/: ${{ folder }}`);
    case "code-folder-missing":
      return resolve(msg`The folder does not exist: ${{ folder }}`);
    case "code-folder-not-folder":
      return resolve(msg`That is a file, not a folder: ${{ folder }}`);
    case "code-folder-not-writable":
      return resolve(msg`This computer cannot write to the folder: ${{ folder }}`);
  }
}
