import {
  type MoorageMainFolder,
  MoorageMainFolderError,
  type MoorageMainFolderPutBack,
} from "@t3tools/contracts/moorageThreadFolders";
import * as Effect from "effect/Effect";

import type { GitCommandError } from "@t3tools/contracts/git";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { readGit } from "../storage/gitWork.ts";
import { readThreadFolderWork } from "./threadFolderWork.ts";

/** A Project is its `origin`: a fork's checkout belongs to the fork. */
const REMOTE = "origin";
const LC_C = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };

const countOf = (folder: string, range: string) =>
  readGit(folder, ["rev-list", "--count", range, "--"]).pipe(
    Effect.map(({ stdout }) => Number.parseInt(stdout, 10)),
    Effect.map((count) => (Number.isNaN(count) ? null : count)),
    Effect.orElseSucceed(() => null),
  );

/** Whether Git made the folder beside another checkout, which then has the Project's branch. */
const isLinkedWorktree = (folder: string) =>
  readGit(folder, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]).pipe(
    Effect.map(({ stdout }) => new Set(stdout.trim().split(/\r?\n/)).size > 1),
    Effect.orElseSucceed(() => true),
  );

/**
 * The branch a Project's own folder is on, next to the one that belongs there. Null for a folder
 * with no branch of its own to go back to: no repository, or a worktree of another checkout.
 */
export const readMainFolder = Effect.fn("MainFolder.read")(function* (
  folder: string,
  expected: string,
) {
  const head = yield* readGit(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    allowNonZeroExit: true,
  }).pipe(Effect.orElseSucceed(() => null));
  // 1 is a HEAD on no branch; anything else is no repository, or none yet.
  if (head === null || (head.exitCode !== 0 && head.exitCode !== 1)) return null;
  if (yield* isLinkedWorktree(folder)) return null;
  const branch = head.stdout.trim() || null;
  return {
    branch,
    behind:
      branch === expected
        ? null
        : yield* countOf(folder, `HEAD..refs/remotes/${REMOTE}/${expected}`),
  } satisfies MoorageMainFolder;
});

const refuse = (reason: MoorageMainFolderError["reason"], detail = "") =>
  Effect.fail(new MoorageMainFolderError({ reason, detail }));

/**
 * Puts a Project's own folder back on its branch, at the newest version the remote has. It only
 * switches and moves forward, and only when nothing in the folder could be lost by it. `idle` fails
 * while an agent works there, and is asked again after the fetch, which can take a while.
 */
export const putMainFolderBack = Effect.fn("MainFolder.putBack")(function* (input: {
  readonly folder: string;
  readonly branch: string;
  readonly checks: Parameters<typeof readThreadFolderWork>[0]["checks"];
  readonly idle: Effect.Effect<void, GitCommandError>;
}) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { folder, branch } = input;
  const idle = input.idle.pipe(Effect.catch((error) => refuse("agent-working", error.detail)));
  const nothingUnsaved = Effect.gen(function* () {
    const work = yield* readThreadFolderWork({ folder, checks: input.checks });
    const more = (work.changedFileCount ?? 0) - work.changedFiles.length;
    if (work.changedFileCount !== 0)
      return yield* refuse(
        "unsaved-files",
        [...work.changedFiles, ...(more > 0 ? [`+${more}`] : [])].join(", "),
      );
    // Commits on no branch would be lost with the HEAD that holds them.
    if (work.looseCommits !== 0)
      return yield* refuse("loose-commits", String(work.looseCommits ?? ""));
    if (work.halfDone !== false) return yield* refuse("half-done");
  });
  const run = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const { exitCode, stderr } = yield* git
      .execute({
        operation: "MainFolder.putBack",
        cwd: folder,
        args,
        env: LC_C,
        timeoutMs: 120_000,
        allowNonZeroExit: true,
      })
      .pipe(Effect.catch((error) => refuse("failed", error.detail)));
    if (exitCode === 0) return;
    const [, elsewhere] = /already (?:checked out|used by worktree) at '(.+?)'/.exec(stderr) ?? [];
    return yield* elsewhere === undefined
      ? refuse("failed", stderr.trim())
      : refuse("branch-elsewhere", elsewhere);
  });

  yield* idle;
  yield* nothingUnsaved;
  yield* git
    .fetchRemoteTrackingBranch({ cwd: folder, remoteName: REMOTE, remoteBranch: branch })
    .pipe(Effect.catch((error) => refuse("unreachable", error.detail)));
  yield* idle;
  yield* nothingUnsaved;

  const remote = `refs/remotes/${REMOTE}/${branch}`;
  const exists = yield* readGit(
    folder,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    { allowNonZeroExit: true },
  ).pipe(
    Effect.map(({ exitCode }) => exitCode === 0),
    Effect.catch((error) => refuse("failed", error.detail)),
  );
  // Without the flag Git replaces ignored files, such as a `.env` that the other branch tracks.
  const safely = ["--quiet", "--no-overwrite-ignore"];
  if (!exists) {
    yield* run(["switch", ...safely, "--track", "--create", branch, `${REMOTE}/${branch}`]);
    return { ownCommits: 0 } satisfies MoorageMainFolderPutBack;
  }
  yield* run(["switch", ...safely, branch]);
  const ownCommits = (yield* countOf(folder, `${remote}..HEAD`)) ?? 0;
  if (ownCommits === 0) yield* run(["merge", "--ff-only", ...safely, remote]);
  return { ownCommits } satisfies MoorageMainFolderPutBack;
});
