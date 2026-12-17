import type { ProjectId, ServerSettings, ThreadEnvMode } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

/** What a computer's config says about fresh folders, as every app reads it. */
export interface FreshFoldersConfig {
  /** Optional, since a config read before the server answered may not have it yet. */
  readonly environment?: { readonly capabilities?: { readonly moorageFreshFolders?: boolean } };
  readonly settings: ServerSettings;
}

/** Whether the computer makes fresh folders at all, whatever its settings. */
export const freshFoldersServed = (config: FreshFoldersConfig | null | undefined): boolean =>
  config?.environment?.capabilities?.moorageFreshFolders === true;

/**
 * Whether a new thread in `projectId` starts in a fresh folder of its own on this computer: the
 * server makes them, and the computer or project has not turned them off. Off, the apps show
 * T3 Code's own choices.
 */
export function freshFoldersOn(
  config: FreshFoldersConfig | null | undefined,
  projectId: ProjectId | null,
): boolean {
  if (!config || !freshFoldersServed(config)) return false;
  return resolveProjectSettings(config.settings, projectId).settings.freshFolderPerThread;
}

/**
 * A new thread's workspace: a fresh folder (the worktree mode) when fresh folders are on and
 * nobody chose a default workspace, else what T3 Code would pick.
 */
export function freshFolderEnvMode(
  config: FreshFoldersConfig | null | undefined,
  projectId: ProjectId | null,
  upstream: ThreadEnvMode,
): ThreadEnvMode {
  if (!config || !freshFoldersOn(config, projectId)) return upstream;
  const resolved = resolveProjectSettings(config.settings, projectId);
  const chosen =
    resolved.sources.defaultThreadEnvMode === "project" ||
    config.settings.defaultThreadEnvMode !== null;
  return chosen ? upstream : "worktree";
}
