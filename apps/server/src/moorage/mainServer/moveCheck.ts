import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ownRepositoryIdentities } from "../../pullRequest/pullRequestSyncKey.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { keepsProducts } from "../products/home.ts";
import { PRODUCTS_STEPS } from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { repositoryKey, repositoryRemote } from "../products/repository.ts";
import { SKILLS_STEPS } from "../skills/SkillsDatabase.ts";
import { readCheckouts } from "../work/WorkBranchMerges.ts";
import { WORK_STEPS } from "../work/WorkDatabase.ts";

/** A linked server drops a call after about 100 idle seconds. */
const LOOKED_WITHIN = Duration.seconds(80);

/** The steps each database has taken. A server can't open one that took a step it does not know. */
const StorageSteps = Schema.Struct({
  products: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  work: Schema.Array(Schema.String),
});
const STORAGE_STEPS: typeof StorageSteps.Type = {
  products: PRODUCTS_STEPS.names,
  skills: SKILLS_STEPS.names,
  work: WORK_STEPS.names,
};

/** What the main server asks the computer that would take over. */
export const ReadyQuestion = Schema.Struct({
  /** As the Projects name them. */
  repositories: Schema.Array(Schema.String),
  /** The computers that need the main server: each has to be linked with it. */
  computers: Schema.Array(EnvironmentId),
  storage: StorageSteps,
});

/** What that computer finds missing on itself. */
export const ReadyAnswer = Schema.Struct({
  /** It keeps lists of its own, which would have to go. */
  keepsOwn: Schema.Boolean,
  /** Its version is older than the storage. */
  olderStorage: Schema.Boolean,
  /** Computers it has no link to with full access. */
  notLinked: Schema.Array(EnvironmentId),
  /** Repositories whose pull requests it can read. */
  readable: Schema.Array(Schema.String),
  /** Repositories whose pull requests it can't read, and why, in words for the person. */
  unreadable: Schema.Array(Schema.Struct({ repository: Schema.String, detail: Schema.String })),
  /** Repositories it has no checkout of, which it needs to see a merge without a pull request. */
  noCheckout: Schema.Array(Schema.String),
});
export type ReadyAnswer = typeof ReadyAnswer.Type;

type Repositories = ReadyAnswer["unreadable"];

/** Why a move can't start, or what would be worse after it. */
export type MoveProblem =
  | {
      readonly reason:
        | "not-linked"
        | "no-full-access"
        | "unreachable"
        | "older"
        | "keeps-own"
        /** It has no link back, which its copies and its agents' tools need. */
        | "not-linked-back";
      readonly detail?: string;
    }
  | { readonly reason: "no-repository-access"; readonly repositories: Repositories }
  | { readonly reason: "no-checkout"; readonly repositories: ReadonlyArray<string> }
  | { readonly reason: "computers-not-linked"; readonly computers: ReadonlyArray<string> };

export interface MoveCheck {
  /** With any of these the move does not start. */
  readonly stops: ReadonlyArray<MoveProblem>;
  /** The person decides. */
  readonly warnings: ReadonlyArray<MoveProblem>;
}

const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/** What of these repositories this computer can follow, with the sign-in and folders it has now. */
const makeRepositoriesHere = Effect.gen(function* () {
  const lookup = yield* Effect.serviceOption(
    SourceControlRepositoryService.SourceControlRepositoryService,
  );
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const enrichment = yield* Effect.serviceOption(ProjectEnrichmentService.ProjectEnrichmentService);

  return Effect.fn("moveCheck.repositoriesHere")(function* (repositories: ReadonlyArray<string>) {
    if (Option.isNone(lookup) || Option.isNone(projects) || Option.isNone(enrichment))
      return yield* unavailable("That server can't look at repositories.");
    const checkouts = yield* readCheckouts(projects.value, enrichment.value).pipe(
      Effect.mapError(() => unavailable("Its projects could not be read.")),
    );
    const held = new Set(
      checkouts.flatMap(({ identity }) =>
        ownRepositoryIdentities(identity).map((own) => own.canonicalKey.toLowerCase()),
      ),
    );
    const read = yield* Effect.forEach(
      repositories,
      Effect.fnUntraced(function* (repository) {
        const key = repositoryKey(repository);
        const kind = sourceControlDefinitions.recognizeRemote(repositoryRemote(repository))?.kind;
        // A host nobody knows has no pull requests to follow; a checkout still shows its merges.
        if (key === null || kind === undefined) return [];
        return yield* lookup.value
          .lookupRepository({ provider: kind, repository: key.split("/").slice(1).join("/") })
          .pipe(
            Effect.as([{ repository, detail: null }]),
            Effect.catch(({ detail }) => Effect.succeed([{ repository, detail }])),
          );
      }),
      { concurrency: 4 },
    );
    return {
      readable: read.flat().flatMap((seen) => (seen.detail === null ? [seen.repository] : [])),
      unreadable: read
        .flat()
        .flatMap(({ repository, detail }) => (detail === null ? [] : [{ repository, detail }])),
      noCheckout: repositories.filter((repository) => {
        const key = repositoryKey(repository);
        return key !== null && !held.has(key);
      }),
    };
  });
});

/** The answer of the computer that would take over. Nothing changes there. */
export const makeAmReady = Effect.gen(function* () {
  const keepsOwn = yield* keepsProducts;
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const repositoriesHere = yield* makeRepositoriesHere;

  return Effect.fn("moveCheck.amReady")(function* ({
    repositories,
    computers,
    storage,
  }: typeof ReadyQuestion.Type) {
    const notLinked = yield* Effect.filter(computers, (environmentId) =>
      Option.isNone(links) || links.value.disabled !== undefined
        ? Effect.succeed(true)
        : Effect.gen(function* () {
            const live = yield* links.value.names;
            const link = yield* links.value.get(environmentId);
            return !(
              live.some((name) => name.environmentId === environmentId) &&
              Option.isSome(link) &&
              link.value.access === "full-access"
            );
          }).pipe(Effect.mapError(({ message }) => unavailable(message))),
    );
    return {
      keepsOwn,
      olderStorage: (["products", "skills", "work"] as const).some((name) =>
        storage[name].some((step) => !STORAGE_STEPS[name].includes(step)),
      ),
      notLinked,
      ...(yield* repositoriesHere(repositories)),
    } satisfies ReadyAnswer;
  });
});

/**
 * Looks, before anything is paused or sent, whether `to` can take over from this main server. What
 * this computer lacks itself is no reason against it: only what the move would make worse counts.
 */
export const makeCheckMove = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const products = yield* ProductStore.ProductStore;
  const repositoriesHere = yield* makeRepositoriesHere;
  const stop = (problem: MoveProblem): MoveCheck => ({ stops: [problem], warnings: [] });

  return Effect.fn("moveCheck.checkMove")(function* (to: EnvironmentId) {
    const link = yield* links.get(to);
    if (Option.isNone(link)) return stop({ reason: "not-linked" });
    if (link.value.access !== "full-access") return stop({ reason: "no-full-access" });
    const here = yield* environment.getEnvironmentId;
    const others = (yield* links.names).filter(({ environmentId }) => environmentId !== to);
    const { products: all } = yield* products.list;
    const repositories = all.flatMap(({ projects }) => projects.map((entry) => entry.repository));

    const [ours, theirs] = yield* Effect.all(
      [
        repositoriesHere(repositories),
        peers
          .call({
            environmentId: to,
            tool: "moorage_main_server_ready",
            arguments: {
              repositories,
              computers: [here, ...others.map(({ environmentId }) => environmentId)],
              storage: STORAGE_STEPS,
            },
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: ReadyAnswer,
          })
          .pipe(
            Effect.timeoutOrElse({
              duration: LOOKED_WITHIN,
              orElse: () =>
                Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" })),
            }),
            Effect.result,
          ),
      ],
      { concurrency: "unbounded" },
    );
    if (theirs._tag === "Failure") {
      const { failure } = theirs;
      // A version before this one has no such tool.
      if (failure.code === "invalid_request") return stop({ reason: "older" });
      return stop({
        reason: "unreachable",
        detail: PeerMcpClient.isPeerTransportFailure(failure) ? failure.diagnosis : failure.message,
      });
    }

    const { keepsOwn, olderStorage, notLinked, readable, unreadable, noCheckout } = theirs.success;
    const lost = unreadable.filter(
      ({ repository }) => !ours.unreadable.some((own) => own.repository === repository),
    );
    const gone = noCheckout.filter((repository) => !ours.noCheckout.includes(repository));
    const unlinked = others.filter(({ environmentId }) => notLinked.includes(environmentId));
    const access: MoveProblem = { reason: "no-repository-access", repositories: lost };
    // Reading nothing that is read here means it isn't signed in: no merge would ever be seen.
    const readsNone = lost.length > 0 && readable.length === 0;
    return {
      stops: [
        ...(keepsOwn ? [{ reason: "keeps-own" as const }] : []),
        ...(olderStorage ? [{ reason: "older" as const }] : []),
        ...(notLinked.includes(here) ? [{ reason: "not-linked-back" as const }] : []),
        ...(readsNone ? [access] : []),
      ],
      warnings: [
        ...(lost.length > 0 && !readsNone ? [access] : []),
        ...(gone.length > 0 ? [{ reason: "no-checkout" as const, repositories: gone }] : []),
        ...(unlinked.length > 0
          ? [
              {
                reason: "computers-not-linked" as const,
                computers: unlinked.map(({ label }) => label),
              },
            ]
          : []),
      ],
    } satisfies MoveCheck;
  });
});
