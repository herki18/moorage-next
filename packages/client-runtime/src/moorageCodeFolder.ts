import { cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";

import {
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryName,
} from "./operations/projects.ts";
import { repositoryRemote } from "./moorageRepositories.ts";

/** Where a computer's Project code goes when its "Add project starts in" setting is empty. */
export const DEFAULT_CODE_FOLDER = "~/code";

/** The two per-computer settings T3 Code already keeps, as each computer's config sends them. */
export interface CodeFolderSettings {
  readonly addProjectBaseDirectory: string;
  readonly ghqCloneLayout: boolean;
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
 * unchanged; an empty one means `~/code` with host folders, never the bare home folder.
 */
export function codeFolderOf(settings: CodeFolderSettings | null | undefined): CodeFolder {
  const written = settings?.addProjectBaseDirectory.trim() ?? "";
  if (written.length === 0) {
    return {
      folder: getAddProjectInitialQuery(DEFAULT_CODE_FOLDER),
      hostFolders: true,
      isDefault: true,
    };
  }
  return {
    folder: getAddProjectInitialQuery(written),
    hostFolders: settings?.ghqCloneLayout === true,
    isDefault: false,
  };
}

/**
 * Where a Project's repository is cloned on a computer, e.g. `~/code/github.com/owner/name`.
 * The repository may be written without `https://`. Null when it names no repository.
 */
export function codeFolderDestination(codeFolder: CodeFolder, repository: string): string | null {
  const remote = repositoryRemote(repository);
  const below =
    (codeFolder.hostFolders ? cloneUrlRepositoryPath(remote) : null) ??
    getCloneDirectoryName(remote);
  return below.length === 0 ? null : getCloneDestinationPath(codeFolder.folder, below);
}

/**
 * Settings patch for a new code folder path. Leaving the default state persists the shown
 * `hostFolders` flag (`true`) so picking a folder keeps host/owner/name clones on.
 */
export function codeFolderPatchForPath(
  current: CodeFolder,
  nextPath: string,
): { readonly addProjectBaseDirectory: string; readonly ghqCloneLayout?: boolean } {
  const trimmed = nextPath.trim();
  if (trimmed.length === 0) {
    return { addProjectBaseDirectory: "", ghqCloneLayout: false };
  }
  return current.isDefault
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
    ? { addProjectBaseDirectory: DEFAULT_CODE_FOLDER, ghqCloneLayout: hostFolders }
    : { ghqCloneLayout: hostFolders };
}
