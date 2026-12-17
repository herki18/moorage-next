import type { ProjectId, ServerSettings, ThreadEnvMode } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

/** What a computer's config says about fresh folders, as every app reads it. */
export interface FreshFoldersConfig {
  /** Optional, since a config read before the server answered may not have it yet. */
  readonly environment?: { readonly capabilities?: { readonly moorageFreshFolders?: boolean } };
  readonly settings: ServerSettings;
}

/** The project a new thread starts in, as fresh folders need it. */
export interface FreshFoldersProject {
  readonly id: ProjectId;
  readonly trackedFolders?: ReadonlyArray<unknown> | undefined;
}

/** Whether the computer makes fresh folders at all, whatever its settings. */
export const freshFoldersServed = (config: FreshFoldersConfig | null | undefined): boolean =>
  config?.environment?.capabilities?.moorageFreshFolders === true;

/**
 * Whether a new thread in `project` starts in a fresh folder of its own on this computer: the
 * server makes them, the computer or project has not turned them off, and the project tracks no
 * other repositories, which get a task folder instead. Off, the apps show T3 Code's own choices.
 */
export function freshFoldersOn(
  config: FreshFoldersConfig | null | undefined,
  project: FreshFoldersProject | null | undefined,
): boolean {
  if (!config || !project || !freshFoldersServed(config)) return false;
  if ((project.trackedFolders?.length ?? 0) > 0) return false;
  return resolveProjectSettings(config.settings, project.id).settings.freshFolderPerThread;
}

/**
 * A new thread's workspace: a fresh folder (the worktree mode) when fresh folders are on and
 * nobody chose a default workspace, else what T3 Code would pick.
 */
export function freshFolderEnvMode(
  config: FreshFoldersConfig | null | undefined,
  project: FreshFoldersProject | null | undefined,
  upstream: ThreadEnvMode,
): ThreadEnvMode {
  if (!config || !project || !freshFoldersOn(config, project)) return upstream;
  const resolved = resolveProjectSettings(config.settings, project.id);
  const chosen =
    resolved.sources.defaultThreadEnvMode === "project" ||
    config.settings.defaultThreadEnvMode !== null;
  return chosen ? upstream : "worktree";
}
