import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { freshFoldersServed } from "@t3tools/client-runtime/moorage-fresh-folders";
import { createMoorageFreshFoldersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-fresh-folders";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageFreshFolderInspection } from "@t3tools/contracts/moorageFreshFolders";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, part, plural } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentServerConfigsAtom } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";

export const freshFoldersEnvironment =
  createMoorageFreshFoldersEnvironmentAtoms(connectionAtomRuntime);

export const freshFolderLabel = (m: M) => m(msg("Fresh folder"));

/** Another thread's folder a new thread can continue in. */
export interface ContinueInSeed {
  readonly title: string;
  readonly branch: string | null;
  readonly worktreePath: string;
}

const CONTINUE_IN_LIMIT = 5;
const NO_SEEDS: ReadonlyArray<ContinueInSeed> = [];
const EMPTY_SEEDS_ATOM = Atom.make(NO_SEEDS);

/**
 * The folders of the project's threads, newest first, one entry per folder. The one chosen for the
 * new thread stays in the list, so the menu shows it as the choice beside the others.
 */
function resolveContinueInSeeds(input: {
  readonly threads: ReadonlyArray<{
    readonly title: string;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly updatedAt: string;
    readonly archivedAt?: string | null;
  }>;
  readonly currentWorktreePath: string | null;
}): ReadonlyArray<ContinueInSeed> {
  const newest = new Map<string, { seed: ContinueInSeed; at: number }>();
  for (const thread of input.threads) {
    const folder = thread.worktreePath;
    if (!folder || (thread.archivedAt ?? null) !== null) continue;
    const at = toSortableTimestamp(thread.updatedAt) ?? 0;
    const known = newest.get(folder);
    if (known && known.at >= at) continue;
    newest.set(folder, {
      seed: { title: thread.title, branch: thread.branch, worktreePath: folder },
      at,
    });
  }
  const seeds = [...newest.values()]
    .toSorted((left, right) => right.at - left.at)
    .map((entry) => entry.seed)
    .filter(
      (seed, index) => index < CONTINUE_IN_LIMIT || seed.worktreePath === input.currentWorktreePath,
    );
  return seeds.length === 0 ? NO_SEEDS : seeds;
}

const continueInSeedsAtomFamily = Atom.family((key: string) => {
  const [environmentId, projectId, currentWorktreePath] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId,
    string | null,
  ];
  const projectRefs = [scopeProjectRef(environmentId, projectId)];
  return Atom.make((get) =>
    resolveContinueInSeeds({
      threads: get(environmentThreadShells.threadShellsForProjectRefsAtom(projectRefs)),
      currentWorktreePath,
    }),
  ).pipe(
    Atom.withEquality(
      (previous: ReadonlyArray<ContinueInSeed>, next: ReadonlyArray<ContinueInSeed>) =>
        previous.length === next.length &&
        previous.every(
          (seed, index) =>
            seed.worktreePath === next[index]?.worktreePath &&
            seed.title === next[index]?.title &&
            seed.branch === next[index]?.branch,
        ),
    ),
    Atom.setIdleTTL(5 * 60_000),
  );
});

/** The folders a new thread can continue in; none while fresh folders are off. */
export function useContinueInSeeds(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly currentWorktreePath: string | null;
}): ReadonlyArray<ContinueInSeed> {
  return useAtomValue(
    input.enabled
      ? continueInSeedsAtomFamily(
          JSON.stringify([input.environmentId, input.projectId, input.currentWorktreePath]),
        )
      : EMPTY_SEEDS_ATOM,
  );
}

const CONTINUE_IN_PREFIX = "continue-in:";
export const continueInValue = (seed: ContinueInSeed) =>
  `${CONTINUE_IN_PREFIX}${seed.worktreePath}`;
export const continueInSeedOf = (
  value: string,
  seeds: ReadonlyArray<ContinueInSeed>,
): ContinueInSeed | null =>
  value.startsWith(CONTINUE_IN_PREFIX)
    ? (seeds.find((seed) => seed.worktreePath === value.slice(CONTINUE_IN_PREFIX.length)) ?? null)
    : null;

/** The entry the new thread continues in, or null while it starts somewhere else. */
export const chosenSeedOf = (
  seeds: ReadonlyArray<ContinueInSeed>,
  worktreePath: string | null,
): ContinueInSeed | null => seeds.find((seed) => seed.worktreePath === worktreePath) ?? null;

/** What deleting a folder would lose, or null when the computer cannot say. */
export async function inspectFolder(
  environmentId: EnvironmentId,
  path: string,
): Promise<MoorageFreshFolderInspection | null> {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!freshFoldersServed(config)) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    freshFoldersEnvironment.inspect,
    { environmentId, input: { path } },
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" ? result.value : null;
}

type FolderWork = Omit<
  MoorageFreshFolderInspection,
  "freshFolder" | "madeAs" | "branch" | "threads"
>;

/** Whether something about the folder is unknown, so it must not pass for saved. */
export const couldNotCheck = (work: FolderWork | null) =>
  work === null ||
  work.localChanges === null ||
  work.halfDone === null ||
  work.submoduleWork === null ||
  work.unpushedCommits === null ||
  work.stashes === null ||
  work.worktrees === null ||
  work.ignoredFileCount === null;

/** The warnings a delete question carries for work only the folder holds. */
function workWarnings(inspection: MoorageFreshFolderInspection | null, m: M): string[] {
  const count = inspection?.unpushedCommits ?? 0;
  const stashes = inspection?.stashes ?? 0;
  const worktrees = inspection?.worktrees ?? 0;
  const ignored = inspection?.ignoredFiles ?? [];
  const names = ignored.join(", ");
  const more = (inspection?.ignoredFileCount ?? 0) - ignored.length;
  // Counted across every branch, so no one branch is named.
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
    ...(inspection?.localChanges === true
      ? [m(msg("It has changes that are not committed. Deleting the folder loses them."))]
      : []),
    ...(inspection?.halfDone === true
      ? [m(msg("A merge or rebase in it is not finished. Deleting the folder loses it."))]
      : []),
    ...(inspection?.submoduleWork === true
      ? [
          m(
            msg(
              "A submodule in it has work that is only there. Deleting the folder loses that work.",
            ),
          ),
        ]
      : []),
    ...(stashes === 0
      ? []
      : [
          m(
            msg`${plural(
              { count: stashes },
              {
                one: part`It has 1 stashed change. Deleting the folder loses it.`,
                other: part`It has ${{ count: stashes }} stashed changes. Deleting the folder loses them.`,
              },
            )}`,
          ),
        ]),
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
    ...(couldNotCheck(inspection)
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
const mayLoseWork = (inspection: MoorageFreshFolderInspection | null) =>
  inspection === null ||
  inspection.localChanges !== false ||
  inspection.halfDone !== false ||
  inspection.submoduleWork !== false ||
  inspection.unpushedCommits !== 0 ||
  inspection.stashes !== 0 ||
  inspection.worktrees !== 0;

function deleteQuestion(
  intro: ReadonlyArray<string>,
  inspection: MoorageFreshFolderInspection | null,
  m: M,
  copyQuestion: string,
) {
  const warnings = workWarnings(inspection, m);
  const isCopy = inspection?.madeAs === "copy";
  return {
    message: [
      ...intro,
      ...(warnings.length === 0 ? [] : ["", ...warnings]),
      "",
      isCopy ? copyQuestion : m(msg("Delete the worktree too?")),
    ].join("\n"),
    confirmLabel: isCopy ? m(msg("Delete folder")) : m(msg("Delete worktree")),
    cancelLabel: isCopy ? m(msg("Keep folder")) : m(msg("Keep worktree")),
  };
}

/**
 * Moorage Next: the question deleting a thread asks about the folder only it uses, naming a fresh
 * folder as one and warning of work only the folder holds. `mustAsk` overrides automatic cleanup,
 * which keeps full copies and must never take unsaved work. Null where the computer makes no fresh
 * folders, so T3 Code's own question stands.
 */
export async function threadFolderDeleteQuestion(
  environmentId: EnvironmentId,
  folder: string,
  displayPath: string,
  m: M,
) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (!freshFoldersServed(config)) return null;
  const inspection = await inspectFolder(environmentId, folder);
  if (inspection !== null && !inspection.freshFolder) return null;
  return {
    ...deleteQuestion(
      [
        inspection?.madeAs === "copy"
          ? m(msg("This thread is the only one using this folder:"))
          : m(msg("This thread is the only one linked to this worktree:")),
        displayPath,
      ],
      inspection,
      m,
      m(msg("Delete the fresh folder too?")),
    ),
    mustAsk: inspection?.madeAs === "copy" || mayLoseWork(inspection),
  };
}

/** Settings' question before deleting a fresh folder: who uses it, and what it alone holds. */
export function freshFolderDeleteQuestion(
  folder: string,
  inspection: MoorageFreshFolderInspection,
  m: M,
) {
  const users = inspection.threads;
  return deleteQuestion(
    [
      users.length === 0
        ? m(msg("No thread uses this folder:"))
        : m(msg("These threads use this folder:")),
      folder,
      ...(users.length === 0
        ? []
        : [
            "",
            ...users.map((user) =>
              user.archived ? m(msg`${{ title: user.title }} (archived)`) : user.title,
            ),
          ]),
    ],
    inspection,
    m,
    m(msg("Delete this fresh folder?")),
  );
}

/** Starts a thread's agent in its folder although setup failed; the retry skips setup. */
export async function markStartAnyway(environmentId: EnvironmentId, threadId: ThreadId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    freshFoldersEnvironment.startAnyway,
    { environmentId, input: { threadId } },
    { reportFailure: true, reportDefect: true },
  );
  return result._tag === "Success";
}
