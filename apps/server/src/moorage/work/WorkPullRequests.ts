import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { ownRepositoryIdentities } from "../../pullRequest/pullRequestSyncKey.ts";
import { forkParked } from "../../serverActivation.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import { makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import * as WorkStore from "./WorkStore.ts";

const WATCH: MoorageWorkActor = { type: "agent", name: "Pull request watch" };
const isCommit = Schema.is(Schema.String.check(Schema.isPattern(/^([0-9a-f]{40}|[0-9a-f]{64})$/)));

/**
 * Follows the pull requests linked to Work Items on their forges. When one merges, its commits
 * and merge commit count as merged, so every item whose landings they carry moves to Merged.
 */
export const start = Effect.gen(function* () {
  const found = yield* Effect.serviceOption(WorkStore.WorkStore);
  if (Option.isNone(found)) return;
  const store = found.value;
  const isMain = yield* makeIsMainServer;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const projects = yield* ProjectService.ProjectService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const checking = yield* Semaphore.make(1);
  const seen = new Set<string>();

  // Reads route by host and repository to whichever checkout serves them; the project only starts it.
  const refOf = Effect.fnUntraced(function* (url: string) {
    const link = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
    if (link === undefined) return undefined;
    const shells = yield* projects.listShells();
    const key = `${link.host}/${link.repository}`.toLowerCase();
    const project =
      shells.find((shell) =>
        ownRepositoryIdentities(shell.repositoryIdentity).some(
          (identity) => identity.canonicalKey.toLowerCase() === key,
        ),
      ) ?? shells[0];
    if (project === undefined) return undefined;
    return {
      projectId: project.id,
      host: link.host,
      repository: link.repository,
      number: link.number,
    } satisfies PullRequestRef;
  });

  const check = Effect.fn("WorkPullRequests.check")(
    function* (url: string) {
      // Lists that are kept and not used ask no forge.
      if (!(yield* isMain)) return;
      const ref = yield* refOf(url);
      if (ref === undefined) return;
      // A held summary or detail never ages out, so a link first seen open would stay open.
      const summary = yield* pullRequests.summary(ref, { bypassCache: true });
      if (summary.state !== "merged") {
        return yield* store.recordPullRequestState({ url, state: summary.state });
      }
      const detail = yield* pullRequests.detail({ ...ref, allowStale: false });
      // A failed read must fail the check: recording the merge drops the link from later sweeps.
      const activity = yield* pullRequests.activity(ref);
      const commits = [
        ...activity.commits.map(({ oid }) => oid),
        detail.headSha,
        detail.mergeCommitSha,
      ].filter((commit): commit is string => commit !== undefined && isCommit(commit));
      if (commits.length === 0) return;
      const { moved } = yield* store.recordMerged(
        { pullRequest: url, commits: [...new Set(commits)].slice(0, 500) },
        WATCH,
      );
      if (moved.length > 0) yield* Effect.logInfo("Work Items moved to Merged", { url, moved });
    },
    (effect, url) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read a Work Item's pull request", { url, cause }),
        ),
      ),
  );

  const checkAll = (only: (url: string) => boolean) =>
    checking.withPermits(1)(
      Effect.gen(function* () {
        const urls = yield* store.unmergedPullRequests;
        const due = urls.filter(only);
        for (const url of due) seen.add(url);
        yield* Effect.forEach(due, check, { discard: true });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not follow Work Items' pull requests", { cause }),
        ),
      ),
    );

  // The first change is the state on subscribing, so this also checks every link at start.
  yield* forkParked(
    Stream.runForEach(store.changes, () => checkAll((url) => !seen.has(url))).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Work changes stopped", { cause })),
    ),
  );
  // T3 Code's own merges say so at once; merges on the forge are found by the sweep.
  const merges = yield* pullRequests.subscribeMerges;
  yield* forkParked(
    Stream.runForEach(merges, (merge) =>
      checkAll((url) => {
        const link = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
        return (
          link?.number === merge.number &&
          link.repository.toLowerCase() === merge.repository.toLowerCase()
        );
      }),
    ),
  );
  yield* forkParked(
    Effect.gen(function* () {
      if (!(yield* backgroundPolicy.shouldRunHostWork)) return;
      yield* checkAll(() => true);
    }).pipe(Effect.delay("5 minutes"), Effect.forever),
  );
});
