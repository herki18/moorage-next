import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { useProjectOfFolder } from "~/moorage/products/scope";
import { environmentThreadShells } from "~/state/threads";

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

/** The folders a new thread can continue in. None outside a Project, where T3 Code's menu stands. */
export function useContinueInSeeds(input: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly currentWorktreePath: string | null;
}): ReadonlyArray<ContinueInSeed> {
  const project = useProjectOfFolder(input.environmentId, input.projectId);
  return useAtomValue(
    input.enabled && project !== undefined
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
