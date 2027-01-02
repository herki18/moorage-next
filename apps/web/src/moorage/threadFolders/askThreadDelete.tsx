import type { MoorageThreadFolderWork } from "@t3tools/contracts/moorageThreadFolders";
import { type M, msg, part, plural, useGT } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";

const couldNotCheck = (work: MoorageThreadFolderWork) =>
  Object.entries(work).some(([key, value]) => key !== "branch" && value === null);

/** What goes with the thread's worktree, by name, and what stays. */
function FolderContents({
  folder,
  work,
}: {
  readonly folder: string;
  readonly work: MoorageThreadFolderWork | null;
}) {
  const gt = useGT();
  const moreChanged = (work?.changedFileCount ?? 0) - (work?.changedFiles.length ?? 0);
  const moreIgnored = (work?.ignoredFileCount ?? 0) - (work?.ignoredFiles.length ?? 0);
  const commits = work?.looseCommits ?? 0;
  const worktrees = work?.worktrees ?? 0;
  const lost: ReadonlyArray<readonly [key: string, what: string]> =
    work === null
      ? []
      : [
          ...work.changedFiles.map(
            (name) => [`changed:${name}`, gt`${{ name }}, not committed`] as const,
          ),
          ...(moreChanged > 0
            ? [
                [
                  "changed",
                  gt`${plural({ count: moreChanged }, { one: part`1 more file, not committed`, other: part`${{ count: moreChanged }} more files, not committed` })}`,
                ] as const,
              ]
            : []),
          ...(commits > 0
            ? [
                [
                  "commits",
                  gt`${plural({ count: commits }, { one: part`1 commit that is on no branch`, other: part`${{ count: commits }} commits that are on no branch` })}`,
                ] as const,
              ]
            : []),
          ...(work.halfDone === true
            ? [["half-done", gt`A merge or rebase that is not finished`] as const]
            : []),
          ...(work.submoduleWork === true ? [["submodule", gt`Work in a submodule`] as const] : []),
          ...(worktrees > 0
            ? [
                [
                  "worktrees",
                  gt`${plural({ count: worktrees }, { one: part`1 other worktree that needs this folder`, other: part`${{ count: worktrees }} other worktrees that need this folder` })}`,
                ] as const,
              ]
            : []),
          ...work.ignoredFiles.map(
            (name) => [`ignored:${name}`, gt`${{ name }}, ignored by Git`] as const,
          ),
          ...(moreIgnored > 0
            ? [
                [
                  "ignored",
                  gt`${plural({ count: moreIgnored }, { one: part`1 more that Git ignores`, other: part`${{ count: moreIgnored }} more that Git ignores` })}`,
                ] as const,
              ]
            : []),
        ];
  return (
    <div className="flex flex-col gap-3 text-sm text-muted-foreground">
      {work === null ? (
        <p className="wrap-anywhere">
          {gt`This thread is the only one linked to this worktree:`} <bdi dir="ltr">{folder}</bdi>
        </p>
      ) : null}
      {lost.length > 0 ? (
        <div className="flex flex-col gap-1">
          <p className="font-medium text-foreground">{gt`Its folder has work that is nowhere else:`}</p>
          <ul className="list-disc ps-5 wrap-anywhere">
            {lost.map(([key, what]) => (
              <li key={key}>{what}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {work !== null && couldNotCheck(work) ? (
        <p className="text-warning-foreground">
          {gt`Could not check all of this folder. Deleting it may lose work that is nowhere else.`}
        </p>
      ) : work !== null && lost.length === 0 ? (
        <p>{gt`Its folder has no unsaved work.`}</p>
      ) : null}
      {work?.branch ? <p>{gt`The branch ${{ branch: work.branch }} stays in any case.`}</p> : null}
    </div>
  );
}

/**
 * Moorage Next: one question for a thread and the worktree only it uses, with what the worktree
 * holds that is nowhere else, and a way out.
 */
export async function askThreadDelete({
  title,
  folder,
  work,
  mayKeep,
  m,
}: {
  readonly title: string;
  readonly folder: string;
  /** False where the computer's own clean-up takes a deleted thread's worktree, whatever is answered. */
  readonly mayKeep: boolean;
  /** Null where the computer does not say what the folder holds. */
  readonly work: MoorageThreadFolderWork | null;
  readonly m: M;
}): Promise<"cancel" | "thread" | "both"> {
  let keepsFolder = false;
  const confirmed = await (requestConfirmDialog(
    [
      m(msg`Delete thread "${{ title }}"?`),
      m(msg("This permanently clears conversation history for this thread.")),
    ].join("\n"),
    {
      variant: "destructive",
      details: <FolderContents folder={folder} work={work} />,
      confirmLabel: m(msg("Delete thread and folder")),
      ...(mayKeep
        ? {
            alternative: {
              label: m(msg("Delete, keep folder")),
              onSelect: () => {
                keepsFolder = true;
              },
            },
          }
        : {}),
    },
  ) ?? false);
  // The second answer runs `onSelect` and then answers false.
  return confirmed ? "both" : keepsFolder ? "thread" : "cancel";
}
