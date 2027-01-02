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

const currentBranch = (folder: string) =>
  readGit(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowNonZeroExit: true }).pipe(
    Effect.map(({ stdout }) => stdout.trim()),
    Effect.orElseSucceed(() => ""),
  );

/**
 * Puts a Project's own folder back on its branch, at the newest version the remote has. It only
 * switches and moves forward, and only when nothing in the folder could be lost by it. `idle` fails
 * while an agent works there. Both are asked again after the fetch, which can take a while.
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
  /** Asks for agents again at the end, since one can start during the slower look at the files. */
  const mayMove = Effect.gen(function* () {
    yield* idle;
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
    yield* idle;
  });
  /** Null when it worked, else what Git said. */
  const run = (args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: "MainFolder.putBack",
        cwd: folder,
        args,
        env: LC_C,
        // Ended halfway, Git leaves files of both branches behind.
        timeoutMs: 30 * 60_000,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map(({ exitCode, stderr }) => (exitCode === 0 ? null : stderr.trim())),
        Effect.catch((error) => Effect.succeed(error.detail)),
      );

  yield* mayMove;
  yield* git
    .fetchRemoteTrackingBranch({ cwd: folder, remoteName: REMOTE, remoteBranch: branch })
    .pipe(Effect.catch((error) => refuse("unreachable", error.detail)));
  yield* mayMove;

  const remote = `refs/remotes/${REMOTE}/${branch}`;
  // Without the flag Git replaces ignored files, such as a `.env` that the other branch tracks.
  const safely = ["--quiet", "--no-overwrite-ignore"];
  // A client that goes away must not stop Git in the middle.
  return yield* Effect.gen(function* () {
    const { exitCode } = yield* readGit(
      folder,
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      { allowNonZeroExit: true },
    ).pipe(Effect.catch((error) => refuse("failed", error.detail)));
    const isNew = exitCode !== 0;
    // `--track` refuses in a clone of a single branch, whose fetches leave this one out.
    const refusal = yield* run(
      isNew
        ? ["switch", ...safely, "--no-track", "--create", branch, remote]
        : ["switch", ...safely, branch],
    );
    // A hook that fails after the switch makes it fail too, with the folder on its branch.
    if (refusal !== null && (yield* currentBranch(folder)) !== branch) {
      const [, elsewhere] =
        /already (?:checked out|used by worktree) at '(.+?)'/.exec(refusal) ?? [];
      return yield* elsewhere === undefined
        ? refuse("failed", refusal)
        : refuse("branch-elsewhere", elsewhere);
    }
    if (isNew) yield* run(["branch", `--set-upstream-to=${REMOTE}/${branch}`, branch]);
    const ownCommits = (yield* countOf(folder, `${remote}..HEAD`)) ?? 0;
    const behind = ownCommits > 0 ? null : yield* run(["merge", "--ff-only", ...safely, remote]);
    // Git would replace ignored files in a submodule that it moves, so they are left to the person.
    const moved = yield* readGit(folder, ["submodule", "status", "--recursive"]).pipe(
      Effect.map(({ stdout }) =>
        stdout.split("\n").flatMap((line) => /^\+\S+ (.+?)(?: \(.*\))?$/.exec(line)?.[1] ?? []),
      ),
      Effect.orElseSucceed(() => []),
    );
    const problem =
      behind ??
      (moved.length === 0 ? null : `Submodules still at the old version: ${moved.join(", ")}.`);
    return { ownCommits, problem } satisfies MoorageMainFolderPutBack;
  }).pipe(Effect.uninterruptible);
});
