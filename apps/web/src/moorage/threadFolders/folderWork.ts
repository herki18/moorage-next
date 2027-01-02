import { createMoorageThreadFoldersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-thread-folders";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageThreadFolderWork } from "@t3tools/contracts/moorageThreadFolders";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentServerConfigsAtom } from "~/state/server";

export const threadFoldersEnvironment =
  createMoorageThreadFoldersEnvironmentAtoms(connectionAtomRuntime);

/** Whether the computer answers for its threads' folders; an older one does not. */
export const answersForFolders = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
    .moorageThreadFolders === true;

/** The computer gave no answer, so nothing about the folder is known. */
const UNKNOWN: MoorageThreadFolderWork = {
  branch: null,
  changedFiles: [],
  changedFileCount: null,
  halfDone: null,
  looseCommits: null,
  submoduleWork: null,
  worktrees: null,
  ignoredFiles: [],
  ignoredFileCount: null,
};

/** Whether deleting the folder could lose work, as far as anyone can tell. */
const mayLoseWork = (work: MoorageThreadFolderWork) =>
  work.changedFileCount !== 0 ||
  work.halfDone !== false ||
  work.submoduleWork !== false ||
  work.looseCommits !== 0 ||
  work.worktrees !== 0;

/**
 * What only the worktree at `folder` holds. `mustAsk` overrides automatic cleanup, which must never
 * take unsaved work. `work` is null where the computer is too old to be asked.
 */
export async function readFolderWork(environmentId: EnvironmentId, folder: string) {
  if (!answersForFolders(environmentId)) return { work: null, mustAsk: false };
  const result = await runAtomCommand(
    appAtomRegistry,
    threadFoldersEnvironment.inspect,
    { environmentId, input: { path: folder } },
    { reportFailure: false, reportDefect: false },
  );
  // Null is a folder kept somewhere the computer does not look, such as a worktree made by hand.
  const work = (result._tag === "Success" ? result.value : null) ?? UNKNOWN;
  return { work, mustAsk: mayLoseWork(work) };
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
