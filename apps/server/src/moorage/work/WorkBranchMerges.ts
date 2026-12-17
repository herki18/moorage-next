import type { MoorageWorkActor, OrchestrationProjectShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ownRepositoryIdentities } from "../../pullRequest/pullRequestSyncKey.ts";
import { forkParked } from "../../serverActivation.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { repositoryKey } from "../products/repository.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as WorkStore from "./WorkStore.ts";

const WATCH: MoorageWorkActor = { type: "agent", name: "Branch watch" };

/**
 * Finds landed commits that reached their Project's branch without a pull request, as when an
 * agent merges into main and pushes, and counts them as merged. It reads the refs of checkouts on
 * this server and never fetches: pushes from here and T3 Code's own status fetches keep them fresh.
 */
export const start = Effect.gen(function* () {
  const foundStore = yield* Effect.serviceOption(WorkStore.WorkStore);
  const foundProducts = yield* Effect.serviceOption(ProductStore.ProductStore);
  if (Option.isNone(foundStore) || Option.isNone(foundProducts)) return;
  const store = foundStore.value;
  const products = foundProducts.value;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const checking = yield* Semaphore.make(1);
  // Commits a checkout's branch did not hold when it pointed at `tip`; a moved branch is asked again.
  const notOnBranch = new Map<string, { readonly tip: string; readonly commits: Set<string> }>();
  // Commits looked at once; a Work change only wakes the check for a new one.
  const seen = new Set<string>();

  const run = (args: ReadonlyArray<string>, cwd: string) =>
    git.execute({ operation: "WorkBranchMerges", cwd, args, allowNonZeroExit: true });

  /** The tip of the Project's branch in a checkout: as last pushed or fetched, else the local one. */
  const branchTip = Effect.fnUntraced(function* (cwd: string, remoteName: string, branch: string) {
    const name =
      branch.trim() !== "" ? branch.trim() : yield* git.resolveDefaultBranchName(cwd, remoteName);
    if (name === null) return undefined;
    for (const ref of [`refs/remotes/${remoteName}/${name}`, `refs/heads/${name}`]) {
      const tip = yield* run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
      if (tip.exitCode === 0) return tip.stdout.trim();
    }
    return undefined;
  });

  /** Live checkouts of a repository, each with the remote that names it there. */
  const checkoutsOf = (shells: ReadonlyArray<OrchestrationProjectShell>, key: string) =>
    Effect.forEach(
      shells.filter((shell) => (shell.archivedAt ?? null) === null),
      (shell) =>
        Effect.gen(function* () {
          // A cold start has not resolved identities yet; read the ones still missing.
          const identity =
            shell.repositoryIdentity ??
            (yield* enrichment.readRepositoryIdentity(shell.workspaceRoot));
          return ownRepositoryIdentities(identity)
            .filter((own) => own.canonicalKey.toLowerCase() === key)
            .map((own) => ({ cwd: shell.workspaceRoot, identity: own }));
        }),
      { concurrency: 4 },
    ).pipe(Effect.map((found) => found.flat()));

  const checkProject = Effect.fnUntraced(function* (
    shells: ReadonlyArray<OrchestrationProjectShell>,
    project: { readonly repository: string; readonly branch: string },
    commits: ReadonlyArray<string>,
  ) {
    const key = repositoryKey(project.repository);
    if (key === null) return [];
    for (const { cwd, identity } of yield* checkoutsOf(shells, key)) {
      const tip = yield* branchTip(cwd, identity.locator.remoteName, project.branch).pipe(
        Effect.catchCause(() => Effect.undefined),
      );
      if (tip === undefined) continue;
      const cacheKey = `${cwd}\0${key}`;
      const cached = notOnBranch.get(cacheKey);
      const missing = cached?.tip === tip ? cached.commits : new Set<string>();
      notOnBranch.set(cacheKey, { tip, commits: missing });
      const web = (identity.webUrl ?? `https://${key}`).replace(/\/+$/, "");
      const merged: Array<{ readonly commit: string; readonly reference: string }> = [];
      for (const commit of commits) {
        if (missing.has(commit)) continue;
        // Exit 1 is "not an ancestor"; 128 is a commit this checkout does not have.
        const result = yield* run(["merge-base", "--is-ancestor", commit, tip], cwd);
        if (result.exitCode === 0) merged.push({ commit, reference: `${web}/commit/${commit}` });
        else missing.add(commit);
      }
      // The first checkout that has the branch decides; another clone holds the same history.
      return merged;
    }
    return [];
  });

  const checkAll = (onlyNew: boolean) =>
    checking.withPermits(1)(
      Effect.gen(function* () {
        const pending = yield* store.unmergedLandings;
        const unseen = pending.filter(({ commit }) => !seen.has(commit));
        if (pending.length === 0 || (onlyNew && unseen.length === 0)) return;
        for (const { commit } of unseen) seen.add(commit);
        const { products: all } = yield* products.list;
        const bySlug = new Map(
          all.flatMap((product) => product.projects.map((project) => [project.slug, project])),
        );
        const shells = yield* projects.listShells();
        const commitsBySlug = new Map<string, Array<string>>();
        for (const { project, commit } of pending)
          commitsBySlug.set(project, [...(commitsBySlug.get(project) ?? []), commit]);
        for (const [slug, commits] of commitsBySlug) {
          const project = bySlug.get(slug);
          if (project === undefined) continue;
          const merged = yield* checkProject(shells, project, commits).pipe(
            Effect.catchCause((cause) =>
              Effect.as(
                Effect.logWarning("Could not read a Project's branch", { slug, cause }),
                [],
              ),
            ),
          );
          if (merged.length === 0) continue;
          const { moved } = yield* store.recordOnBranch({ merged }, WATCH);
          if (moved.length > 0)
            yield* Effect.logInfo("Work Items moved to Merged", { slug, moved });
        }
      }).pipe(
        Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not follow Work Items' branches", { cause }),
        ),
      ),
    );

  // The first change is the state on subscribing, so this also checks every landing at start.
  yield* forkParked(
    Stream.runForEach(store.changes, () => checkAll(true)).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Work changes stopped", { cause })),
    ),
  );
  yield* forkParked(
    Effect.gen(function* () {
      if (!(yield* backgroundPolicy.shouldRunHostWork)) return;
      yield* checkAll(false);
    }).pipe(Effect.delay("5 minutes"), Effect.forever),
  );
});
