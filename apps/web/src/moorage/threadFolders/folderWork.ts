import { createMoorageThreadFoldersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-thread-folders";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageThreadFolderWork } from "@t3tools/contracts/moorageThreadFolders";
import { type M, msg, part, plural } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentServerConfigsAtom } from "~/state/server";

const threadFoldersEnvironment = createMoorageThreadFoldersEnvironmentAtoms(connectionAtomRuntime);

/** Whether the computer answers for its threads' folders; an older one does not. */
export const answersForFolders = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
    .moorageThreadFolders === true;

/** The computer gave no answer, so nothing about the folder is known. */
const UNKNOWN: MoorageThreadFolderWork = {
  localChanges: null,
  halfDone: null,
  looseCommits: null,
  submoduleWork: null,
  worktrees: null,
  ignoredFiles: [],
  ignoredFileCount: null,
};

const couldNotCheck = (work: MoorageThreadFolderWork) =>
  Object.values(work).some((value) => value === null);

/** What the delete question says about work only the folder holds. */
function workWarnings(work: MoorageThreadFolderWork, m: M): string[] {
  const count = work.looseCommits ?? 0;
  const worktrees = work.worktrees ?? 0;
  const ignored = work.ignoredFiles;
  const names = ignored.join(", ");
  const more = (work.ignoredFileCount ?? 0) - ignored.length;
  return [
    ...(count === 0
      ? []
      : [
          m(
            msg`${plural(
              { count },
              {
                one: part`1 commit is not pushed. Deleting the folder loses it.`,
                other: part`${{ count }} commits are not pushed. Deleting the folder loses them.`,
              },
            )}`,
          ),
        ]),
    ...(work.localChanges === true
      ? [m(msg("It has changes that are not committed. Deleting the folder loses them."))]
      : []),
    ...(work.halfDone === true
      ? [m(msg("A merge or rebase in it is not finished. Deleting the folder loses it."))]
      : []),
    ...(work.submoduleWork === true
      ? [
          m(
            msg(
              "A submodule in it has work that is only there. Deleting the folder loses that work.",
            ),
          ),
        ]
      : []),
    ...(worktrees === 0
      ? []
      : [
          m(
            msg`${plural(
              { count: worktrees },
              {
                one: part`1 other worktree needs this folder. It is lost or stops working.`,
                other: part`${{ count: worktrees }} other worktrees need this folder. They are lost or stop working.`,
              },
            )}`,
          ),
        ]),
    ...(ignored.length === 0
      ? []
      : [
          more > 0
            ? m(
                msg`${plural(
                  { count: more },
                  {
                    one: part`Files Git ignores go too: ${{ names }} and 1 more.`,
                    other: part`Files Git ignores go too: ${{ names }} and ${{ count: more }} more.`,
                  },
                )}`,
              )
            : m(msg`Files Git ignores go too: ${{ names }}.`),
        ]),
    ...(couldNotCheck(work)
      ? [
          m(
            msg(
              "Could not check this folder for work that is not committed or pushed. Deleting it may lose that work.",
            ),
          ),
        ]
      : []),
  ];
}

/** Whether deleting the folder could lose work, as far as anyone can tell. */
const mayLoseWork = (work: MoorageThreadFolderWork) =>
  work.localChanges !== false ||
  work.halfDone !== false ||
  work.submoduleWork !== false ||
  work.looseCommits !== 0 ||
  work.worktrees !== 0;

/**
 * Moorage Next: the question deleting a thread asks about the worktree only it uses, with what is
 * nowhere else. `mustAsk` overrides automatic cleanup, which must never take unsaved work. Null
 * where the computer does not answer for the folder, so T3 Code's own question stands.
 */
export async function threadFolderDeleteQuestion(
  environmentId: EnvironmentId,
  folder: string,
  displayPath: string,
  m: M,
) {
  if (!answersForFolders(environmentId)) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadFoldersEnvironment.inspect,
    { environmentId, input: { path: folder } },
    { reportFailure: false, reportDefect: false },
  );
  const work = result._tag === "Success" ? result.value : UNKNOWN;
  if (work === null) return null;
  const warnings = workWarnings(work, m);
  return {
    message: [
      m(msg("This thread is the only one linked to this worktree:")),
      displayPath,
      ...(warnings.length === 0 ? [] : ["", ...warnings]),
      "",
      m(msg("Delete the worktree too?")),
    ].join("\n"),
    mustAsk: mayLoseWork(work),
  };
}

/** Starts a thread's agent in its folder although setup failed; the retry skips setup. */
export async function markStartAnyway(environmentId: EnvironmentId, threadId: ThreadId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadFoldersEnvironment.startAnyway,
    { environmentId, input: { threadId } },
    { reportFailure: true, reportDefect: true },
  );
  return result._tag === "Success";
}
