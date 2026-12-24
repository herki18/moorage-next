import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity, ThreadEnvMode } from "@t3tools/contracts/environment";
import {
  isForgottenMoorageCheckout,
  isMoorageCheckoutOf,
} from "@t3tools/contracts/moorageProducts";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import { oneRepositorySpelling, repositoryKey } from "./moorageRepositories.ts";
import type { ProductEntry } from "./moorageSampleWork.ts";

/** What a computer's config says about fresh folders, as every app reads it. */
export interface FreshFoldersConfig {
  /** Optional, since a config read before the server answered may not have it yet. */
  readonly environment?: { readonly capabilities?: { readonly moorageFreshFolders?: boolean } };
  readonly settings: ServerSettings;
}

/** A folder T3 Code knows, as new threads need it. */
export interface FreshFoldersFolder {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly isScratch?: boolean | undefined;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly trackedFolders?: ReadonlyArray<unknown> | undefined;
}

/** Whether the computer knows fresh folders at all, whatever its settings. */
export const freshFoldersServed = (config: FreshFoldersConfig | null | undefined): boolean =>
  config?.environment?.capabilities?.moorageFreshFolders === true;

/** Whether the folder is a Project's code: its checkout, or the one still being cloned for it. */
const isProjectsFolder = (
  folder: FreshFoldersFolder,
  products: ReadonlyArray<ProductEntry>,
): boolean =>
  products.some((product) =>
    product.projects.some(
      (project) =>
        (isMoorageCheckoutOf(repositoryKey(project.repository), folder, oneRepositorySpelling) ||
          (project.defaultCheckouts ?? []).some(
            (kept) => kept.environmentId === folder.environmentId && kept.projectId === folder.id,
          )) &&
        !isForgottenMoorageCheckout(project, {
          environmentId: folder.environmentId,
          projectId: folder.id,
        }),
    ),
  );

/**
 * Whether a new thread in `folder` starts in a fresh folder of its own: the folder is a Project's
 * code, the computer or project has not turned fresh folders off, and it tracks no other
 * repositories, which get a task folder instead. Anywhere else T3 Code's own choices stand.
 */
export function freshFoldersOn(
  config: FreshFoldersConfig | null | undefined,
  folder: FreshFoldersFolder | null | undefined,
  products: ReadonlyArray<ProductEntry>,
): boolean {
  if (!config || !folder || !freshFoldersServed(config)) return false;
  if ((folder.trackedFolders?.length ?? 0) > 0) return false;
  return (
    resolveProjectSettings(config.settings, folder.id).settings.freshFolderPerThread &&
    isProjectsFolder(folder, products)
  );
}

/**
 * A new thread's workspace: a fresh folder (the worktree mode) when fresh folders are on and
 * nobody chose a default workspace, else what T3 Code would pick.
 */
export function freshFolderEnvMode(
  config: FreshFoldersConfig | null | undefined,
  folder: FreshFoldersFolder | null | undefined,
  products: ReadonlyArray<ProductEntry>,
  upstream: ThreadEnvMode,
): ThreadEnvMode {
  if (!config || !folder || !freshFoldersOn(config, folder, products)) return upstream;
  const resolved = resolveProjectSettings(config.settings, folder.id);
  const chosen =
    resolved.sources.defaultThreadEnvMode === "project" ||
    config.settings.defaultThreadEnvMode !== null;
  return chosen ? upstream : "worktree";
}

/** Whether the setup script is what failed, so the agent can start without it. */
export const setupScriptFailed = (snapshot: WorktreeSetupSnapshot) =>
  snapshot.phase === "failed" &&
  snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed");
