import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageMainFolder,
  MoorageMainFolderError,
  type MoorageMainFolderPutBack,
} from "@t3tools/contracts/moorageThreadFolders";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg, part, plural, type M } from "gt-i18n";

import { thrownErrorMessage } from "./errors/index.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./state/runtime.ts";

const isMainFolderError = Schema.is(MoorageMainFolderError);

/** A Project's own folder that is on another branch than the Project's. */
export interface WrongBranch {
  /** Null when it is on none. */
  readonly branch: string | null;
  readonly expected: string;
  readonly behind: number;
}

/**
 * Whether a Project's folder is worth pointing out. Not when its branch is one the computer has
 * never seen, nor where threads work in the folder itself, which puts it on branches of their own.
 */
export function wrongBranchOf(
  main: MoorageMainFolder | null,
  expected: string,
  projectId: ProjectId,
  settings: Pick<ServerSettings, "defaultThreadEnvMode" | "projectSettingsOverrides"> | undefined,
): WrongBranch | null {
  if (main === null || main.behind === null || main.branch === expected) return null;
  const workspace =
    settings?.projectSettingsOverrides[projectId]?.defaultThreadEnvMode ??
    settings?.defaultThreadEnvMode;
  return workspace === "worktree" ? { branch: main.branch, expected, behind: main.behind } : null;
}

/** The whole of it, for the page that can put the folder back. */
export function wrongBranchText({ branch, expected, behind }: WrongBranch, m: M): string {
  return [
    branch === null
      ? m(msg`On no branch instead of ${{ expected }}.`)
      : m(msg`On ${{ branch }} instead of ${{ expected }}.`),
    ...(behind === 0
      ? []
      : [
          m(
            msg`${plural(
              { count: behind },
              { one: part`1 commit behind.`, other: part`${{ count: behind }} commits behind.` },
            )}`,
          ),
        ]),
    m(msg("New threads are not affected.")),
  ].join(" ");
}

/** Why the folder was not put back. */
function putBackRefusalText(error: unknown, branch: string, m: M): string {
  if (!isMainFolderError(error))
    return thrownErrorMessage(error, m) ?? m(msg("An error occurred."));
  const { reason, detail } = error;
  switch (reason) {
    case "unsaved-files":
      return detail === ""
        ? m(msg("The computer could not check it for unsaved work."))
        : m(msg`These files are not committed: ${{ files: detail }}. Commit or remove them first.`);
    case "half-done":
      return m(msg("A merge or rebase in it is not finished. Finish or stop it first."));
    case "loose-commits":
      return m(msg("It has commits that are on no branch. Give them a branch first."));
    case "unreachable":
      return m(
        msg("The computer can't reach the repository's host. Check its network, then try again."),
      );
    case "branch-elsewhere":
      return m(msg`${{ branch }} is in use in another folder: ${{ folder: detail }}.`);
    case "agent-working":
    case "failed":
      return detail;
  }
}

/** Said when the folder is back on its branch but not at the newest version, else null. */
function putBackNote({ ownCommits, problem }: MoorageMainFolderPutBack, m: M): string | null {
  if (ownCommits > 0)
    return m(
      msg`${plural(
        { count: ownCommits },
        {
          one: part`It has 1 commit that was never pushed, so the newest version was not added.`,
          other: part`It has ${{ count: ownCommits }} commits that were never pushed, so the newest version was not added.`,
        },
      )}`,
    );
  return problem === null
    ? null
    : m(msg`It could not be brought to the newest version. ${{ problem }}`);
}

/** What a person is told after putting a Project's folder back. */
export interface PutBackAnswer {
  readonly title: string;
  /** Why it was not put back, or what the folder still lacks although it was. */
  readonly detail: string | null;
}

export function putBackAnswer(
  result: AtomCommandResult<MoorageMainFolderPutBack, unknown>,
  { name, branch }: { readonly name: string; readonly branch: string },
  m: M,
): PutBackAnswer {
  return result._tag === "Failure"
    ? {
        title: m(msg`${{ name }} was not put back on ${{ branch }}`),
        detail: putBackRefusalText(squashAtomCommandFailure(result), branch, m),
      }
    : {
        title: m(msg`${{ name }} is back on ${{ branch }}`),
        detail: putBackNote(result.value, m),
      };
}
