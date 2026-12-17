import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { freshFoldersServed } from "@t3tools/client-runtime/moorage-fresh-folders";
import { createMoorageFreshFoldersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-fresh-folders";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type {
  EnvironmentId,
  MoorageFreshFolderInspection,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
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

/** The project's other threads' folders, newest first, one entry per folder. */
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
    if (!folder || folder === input.currentWorktreePath || (thread.archivedAt ?? null) !== null)
      continue;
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
    .slice(0, CONTINUE_IN_LIMIT)
    .map((entry) => entry.seed);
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

/** The warnings a delete question carries for work only the folder holds. */
function workWarnings(inspection: MoorageFreshFolderInspection | null, m: M): string[] {
  const count = inspection?.unpushedCommits ?? 0;
  const unknown =
    inspection === null ||
    inspection.localChanges === null ||
    (inspection.madeAs === "copy" && inspection.unpushedCommits === null);
  const branch = inspection?.branch ?? "";
  return [
    ...(count === 0
      ? []
      : [
          branch === ""
            ? m(
                msg`${plural(
                  { count },
                  {
                    one: part`1 commit is not pushed. Deleting the folder loses it.`,
                    other: part`${{ count }} commits are not pushed. Deleting the folder loses them.`,
                  },
                )}`,
              )
            : m(
                msg`${plural(
                  { count },
                  {
                    one: part`1 commit on ${{ branch }} is not pushed. Deleting the folder loses it.`,
                    other: part`${{ count }} commits on ${{ branch }} are not pushed. Deleting the folder loses them.`,
                  },
                )}`,
              ),
        ]),
    ...(inspection?.localChanges === true
      ? [m(msg("It has changes that are not committed. Deleting the folder loses them."))]
      : []),
    ...(unknown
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
  inspection === null || inspection.localChanges !== false || inspection.unpushedCommits !== 0;

function deleteQuestion(
  intro: ReadonlyArray<string>,
  inspection: MoorageFreshFolderInspection | null,
  m: M,
) {
  const warnings = workWarnings(inspection, m);
  const fresh = inspection?.freshFolder === true;
  return {
    message: [
      ...intro,
      ...(warnings.length === 0 ? [] : ["", ...warnings]),
      "",
      fresh ? m(msg("Delete the fresh folder too?")) : m(msg("Delete the worktree too?")),
    ].join("\n"),
    confirmLabel: fresh ? m(msg("Delete folder")) : m(msg("Delete worktree")),
    cancelLabel: fresh ? m(msg("Keep folder")) : m(msg("Keep worktree")),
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
        inspection === null
          ? m(msg("This thread is the only one linked to this worktree:"))
          : m(msg("This thread is the only one using this folder:")),
        displayPath,
      ],
      inspection,
      m,
    ),
    mustAsk: inspection?.madeAs === "copy" || mayLoseWork(inspection),
  };
}

/** Settings' question before deleting a fresh folder: who uses it, and what it alone holds. */
export function freshFolderDeleteQuestion(
  folder: string,
  inspection: MoorageFreshFolderInspection | null,
  m: M,
) {
  const users = inspection?.threads ?? [];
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
    { ...(inspection ?? NOT_INSPECTED), freshFolder: true },
    m,
  );
}

const NOT_INSPECTED: MoorageFreshFolderInspection = {
  freshFolder: true,
  madeAs: null,
  branch: null,
  unpushedCommits: null,
  localChanges: null,
  threads: [],
};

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
