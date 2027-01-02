import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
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
import { makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import * as WorkStore from "./WorkStore.ts";

const WATCH: MoorageWorkActor = { type: "agent", name: "Branch watch" };

/** A folder on this server that holds a repository, as the server identified it. */
export interface Checkout {
  readonly cwd: string;
  readonly identity: RepositoryIdentity | null;
}

/**
 * Finds landed commits that reached their Project's branch without a pull request, as when an
 * agent merges into main and pushes, and counts them as merged. It reads the refs of checkouts on
 * this server and never fetches: pushes from here and T3 Code's own status fetches keep them fresh.
 * `onlyNew` skips the check unless a landing it has not looked at yet is waiting.
 */
export const makeCheck = Effect.fnUntraced(function* (input: {
  readonly store: WorkStore.WorkStore["Service"];
  readonly products: ProductStore.ProductStore["Service"];
  readonly checkouts: Effect.Effect<ReadonlyArray<Checkout>, ProjectService.ProjectOperationError>;
}) {
  const { store, products } = input;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const checking = yield* Semaphore.make(1);
  // Commits a checkout's branch did not hold when it pointed at `tip`; a moved branch is asked again.
  const notOnBranch = new Map<string, { readonly tip: string; readonly commits: Set<string> }>();
  // Commits looked at once; a Work change only wakes the check for a new one.
  const seen = new Set<string>();
  // Projects whose branch was missing when last looked for, so each is logged once.
  const warned = new Set<string>();

  const run = (args: ReadonlyArray<string>, cwd: string) =>
    git.execute({ operation: "WorkBranchMerges", cwd, args, allowNonZeroExit: true });

  /**
   * A branch's tip in a checkout, as last pushed or fetched, else the local one; `branch` null is
   * the repository's default branch.
   */
  const branchTip = Effect.fnUntraced(function* (
    { cwd, identity }: { readonly cwd: string; readonly identity: RepositoryIdentity },
    branch: string | null,
  ) {
    const { remoteName } = identity.locator;
    const name = branch ?? (yield* git.resolveDefaultBranchName(cwd, remoteName));
    if (name === null) return undefined;
    for (const ref of [`refs/remotes/${remoteName}/${name}`, `refs/heads/${name}`]) {
      const read = yield* run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
      if (read.exitCode === 0) return { name, tip: read.stdout.trim() };
      // Exit 1 is "no such ref"; anything else means that git could not look.
      if (read.exitCode !== 1) return "unread" as const;
    }
    return undefined;
  });

  /** The first checkout that has the branch, with its tip; another clone holds the same history. */
  const checkoutWith = Effect.fnUntraced(function* (
    checkouts: ReadonlyArray<{ readonly cwd: string; readonly identity: RepositoryIdentity }>,
    branch: string | null,
  ) {
    let unread = false;
    for (const checkout of checkouts) {
      const read = yield* branchTip(checkout, branch).pipe(
        Effect.catchCause(() => Effect.succeed("unread" as const)),
      );
      if (read === "unread") unread = true;
      else if (read !== undefined) return { ...checkout, ...read };
    }
    return unread ? ("unread" as const) : undefined;
  });

  /**
   * Where the Project's branch is read. The repository's default branch stands in only when git says
   * that no checkout has the Project's: what counts as merged stays so, and a failed read must not
   * count work on another branch.
   */
  const findBranch = Effect.fnUntraced(function* (
    checkouts: ReadonlyArray<{ readonly cwd: string; readonly identity: RepositoryIdentity }>,
    key: string,
    branch: string,
  ) {
    const named = branch === "" ? undefined : yield* checkoutWith(checkouts, branch);
    if (named === "unread") return undefined;
    if (named !== undefined) {
      warned.delete(key);
      return named;
    }
    const standIn = yield* checkoutWith(checkouts, null);
    const found = standIn === "unread" ? undefined : standIn;
    if (branch !== "" && checkouts.length > 0 && !warned.has(key)) {
      warned.add(key);
      yield* Effect.logWarning("A Project's branch is not in its repository", {
        repository: key,
        branch,
        used: found?.name ?? null,
      });
    }
    return found;
  });

  /** The checkouts of a repository, each with the remote that names it there. */
  const checkoutsOf = (checkouts: ReadonlyArray<Checkout>, key: string) =>
    checkouts.flatMap(({ cwd, identity }) =>
      ownRepositoryIdentities(identity)
        .filter((own) => own.canonicalKey.toLowerCase() === key)
        .map((own) => ({ cwd, identity: own })),
    );

  const checkProject = Effect.fnUntraced(function* (
    checkouts: ReadonlyArray<Checkout>,
    project: { readonly repository: string; readonly branch: string },
    commits: ReadonlyArray<string>,
  ) {
    const key = repositoryKey(project.repository);
    if (key === null) return [];
    const found = yield* findBranch(checkoutsOf(checkouts, key), key, project.branch.trim());
    if (found === undefined) return [];
    const { cwd, identity, tip } = found;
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
    return merged;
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
        const checkouts = yield* input.checkouts;
        const commitsBySlug = new Map<string, Array<string>>();
        for (const { project, commit } of pending)
          commitsBySlug.set(project, [...(commitsBySlug.get(project) ?? []), commit]);
        for (const [slug, commits] of commitsBySlug) {
          const project = bySlug.get(slug);
          if (project === undefined) continue;
          const merged = yield* checkProject(checkouts, project, commits).pipe(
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

  return checkAll;
});

export const start = Effect.gen(function* () {
  const foundStore = yield* Effect.serviceOption(WorkStore.WorkStore);
  const foundProducts = yield* Effect.serviceOption(ProductStore.ProductStore);
  if (Option.isNone(foundStore) || Option.isNone(foundProducts)) return;
  const store = foundStore.value;
  const isMain = yield* makeIsMainServer;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const checkouts = projects.listShells().pipe(
    Effect.flatMap((shells) =>
      Effect.forEach(
        shells.filter((shell) => (shell.archivedAt ?? null) === null),
        (shell) =>
          Effect.gen(function* () {
            // A cold start has not resolved identities yet; read the ones still missing.
            const identity =
              shell.repositoryIdentity ??
              (yield* enrichment.readRepositoryIdentity(shell.workspaceRoot));
            return { cwd: shell.workspaceRoot, identity } satisfies Checkout;
          }),
        { concurrency: 4 },
      ),
    ),
  );
  const check = yield* makeCheck({ store, products: foundProducts.value, checkouts });
  const checkAll = (changed: boolean) =>
    Effect.flatMap(isMain, (here) => (here ? check(changed) : Effect.void));

  // Items an earlier release left In progress with everything merged. Lists that are kept and not
  // used stay as they are.
  const settleLeftBehind = Effect.flatMap(isMain, (here) =>
    here ? store.settleAll(WATCH) : Effect.succeed({ moved: [] }),
  ).pipe(
    Effect.tap(({ moved }) =>
      moved.length > 0 ? Effect.logInfo("Work Items moved to Merged", { moved }) : Effect.void,
    ),
    Effect.catchCause((cause) => Effect.logWarning("Could not settle Work Items", { cause })),
  );

  // The first change is the state on subscribing, so this also checks every landing at start.
  yield* forkParked(
    settleLeftBehind.pipe(
      Effect.andThen(Stream.runForEach(store.changes, () => checkAll(true))),
      Effect.catchCause((cause) => Effect.logWarning("Work changes stopped", { cause })),
    ),
  );
  // A push to the branch changes no Work, so this is how it is seen. A branch that has not moved
  // costs one rev-parse per Project, so the wait stays short.
  yield* forkParked(
    Effect.gen(function* () {
      if (!(yield* backgroundPolicy.shouldRunHostWork)) return;
      yield* checkAll(false);
    }).pipe(Effect.delay("1 minute"), Effect.forever),
  );
});
