import type { WorktreeSetupSnapshot, WorktreeSetupStageId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** A fresh folder's own name for a setup stage, or null where the worktree's name fits. */
export function freshFolderStageLabel(
  snapshot: WorktreeSetupSnapshot,
  id: WorktreeSetupStageId,
  resolve: M,
): string | null {
  if (snapshot.freshFolder === undefined) return null;
  switch (id) {
    case "fetch":
      return resolve(msg("Update the shared copy"));
    case "checkout":
      return snapshot.freshFolder === "copy"
        ? resolve(msg("Copy to a fresh folder"))
        : resolve(msg("Make a fresh worktree"));
    default:
      return null;
  }
}

/** The setup card's heading for a fresh folder, or null for a worktree. */
export function freshFolderHeader(snapshot: WorktreeSetupSnapshot, resolve: M): string | null {
  if (snapshot.freshFolder === undefined) return null;
  switch (snapshot.phase) {
    case "running":
      return resolve(msg("Making a fresh folder…"));
    case "done":
      return snapshot.stages.some((stage) => stage.status === "failed")
        ? resolve(msg("Fresh folder ready, setup script failed"))
        : resolve(msg("Fresh folder ready"));
    case "failed":
      return resolve(msg("Fresh folder setup failed"));
    case "cancelled":
      return resolve(msg("Fresh folder setup cancelled"));
  }
}

/** Whether the card offers Start anyway: a fresh folder whose setup script failed the launch. */
export const freshFolderCanStartAnyway = (snapshot: WorktreeSetupSnapshot) =>
  snapshot.freshFolder !== undefined &&
  snapshot.phase === "failed" &&
  snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed");
