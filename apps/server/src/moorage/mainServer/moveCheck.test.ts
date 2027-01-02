import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlRepositoryError } from "@t3tools/contracts/sourceControl";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as MainServerHandlers from "./handlers.ts";
import { makeCheckMove } from "./moveCheck.ts";
import { MainServerToolkit } from "./tools.ts";

const studio = descriptorOf("environment-studio", "Studio", { moorageProducts: true });
const laptop = descriptorOf("environment-laptop", "Laptop", { moorageMainServer: true });
const APP = "github.com/example/wayfarer-app";
const SITE = "github.com/example/wayfarer-site";
const SIGN_IN = "Sign in with gh auth login.";

/** A service of which the check uses only these. */
const partly = <I, S>(service: Context.Service<I, S>, used: Partial<S>) =>
  Layer.succeed(service, used as S);

interface Computer {
  /** Repositories its GitHub sign-in reads. */
  readonly reads: ReadonlyArray<string>;
  /** Repositories it has a folder of. */
  readonly holds: ReadonlyArray<string>;
}

/** A computer's GitHub sign-in and folders. */
const layerRepositories = ({ reads, holds }: Computer) =>
  Layer.mergeAll(
    partly(SourceControlRepositoryService.SourceControlRepositoryService, {
      lookupRepository: ({ provider, repository }) =>
        reads.includes(`github.com/${repository}`)
          ? Effect.succeed({
              provider,
              nameWithOwner: repository,
              url: `https://github.com/${repository}`,
              sshUrl: `git@github.com:${repository}.git`,
            })
          : Effect.fail(
              new SourceControlRepositoryError({
                provider,
                operation: "lookupRepository",
                detail: SIGN_IN,
              }),
            ),
    }),
    partly(ProjectService.ProjectService, {
      listShells: () =>
        Effect.succeed(
          holds.map((key) => ({
            id: ProjectId.make(key),
            title: key,
            workspaceRoot: `/code/${key}`,
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: DateTime.formatIso(DateTime.makeUnsafe(0)),
            updatedAt: DateTime.formatIso(DateTime.makeUnsafe(0)),
          })),
        ),
    }),
    partly(ProjectEnrichmentService.ProjectEnrichmentService, {
      readRepositoryIdentity: (folder) => {
        const canonicalKey = folder.slice("/code/".length);
        return Effect.succeed({
          canonicalKey,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://${canonicalKey}.git`,
          },
        });
      },
    }),
  );

/** The links a computer has to others, without asking those. */
const layerLinks = (linked: Readonly<Record<string, AuthMcpClientAccess>>) =>
  partly(PeerLinks.PeerLinks, {
    names: Effect.succeed(
      Object.keys(linked).map((id) => ({ environmentId: EnvironmentId.make(id), label: id })),
    ),
    get: (environmentId) =>
      Effect.succeed(
        Option.map(Option.fromNullishOr(linked[environmentId]), (access) => ({
          environmentId,
          label: environmentId,
          urls: ["http://localhost:1"],
          access,
          linkedAt: DateTime.makeUnsafe(0),
          expiresAt: DateTime.makeUnsafe(0),
          lastReachedAt: null,
          lastError: null,
        })),
      ),
  });

/** What the studio's check says of the laptop as the one to take over. */
const check = Effect.fnUntraced(
  function* (
    there: Computer & {
      readonly linked?: Readonly<Record<string, AuthMcpClientAccess>>;
      readonly keeps?: boolean;
      readonly older?: boolean;
      /** Of the studio's link to it; null: none. */
      readonly access?: AuthMcpClientAccess | null;
      /** The studio is linked with a third computer too. */
      readonly tower?: boolean;
    },
    here: Computer = { reads: [APP, SITE], holds: [APP, SITE] },
  ) {
    const taker = yield* servePeer(
      laptop,
      there.older === true
        ? Layer.empty
        : McpHttpServer.toolkitRegistration(MainServerToolkit, MainServerHandlers.layer).pipe(
            Layer.provide(layerRepositories(there)),
            Layer.provide(layerLinks(there.linked ?? { [studio.environmentId]: "full-access" })),
            Layer.provide(liveThreadsLayer),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { T3CODE_MOORAGE_PRODUCTS: String(there.keeps === true) },
                }),
              ),
            ),
          ),
    );
    const services = yield* Layer.build(
      Layer.mergeAll(
        layerLinkingEnvironment(studio),
        layerRepositories(here),
        Layer.fresh(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
      ),
    );
    const products = Context.get(services, ProductStore.ProductStore);
    const { slug } = yield* products.addProduct({ name: "Wayfarer" });
    for (const repository of [APP, SITE]) yield* products.addProject({ product: slug, repository });
    const checkMove = yield* makeCheckMove.pipe(Effect.provideContext(services));
    const links = Context.get(services, PeerLinks.PeerLinks);
    if (there.access !== null) yield* linkTo(links, taker, there.access ?? "full-access");
    if (there.tower === true) {
      const ownSocket = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      const tower = yield* servePeer(descriptorOf("environment-tower", "Tower"), Layer.empty).pipe(
        Effect.provideContext(ownSocket),
      );
      yield* linkTo(links, tower, "full-access");
    }
    return yield* checkMove(laptop.environmentId);
  },
  Effect.scoped,
  Effect.provide(Layer.fresh(NodeHttpServer.layerTest)),
);

const all: Computer = { reads: [APP, SITE], holds: [APP, SITE] };

it.live("lets a computer take over that can do all this one can", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* check(all), { stops: [], warnings: [] });
    // What is missing here too is no reason against the other.
    const some: Computer = { reads: [APP], holds: [APP] };
    assert.deepStrictEqual(yield* check(some, some), { stops: [], warnings: [] });
  }),
);

it.live("stops before the move when the new computer could not do the job", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* check({ ...all, reads: [] }), {
      stops: [
        {
          reason: "no-repository-access",
          repositories: [APP, SITE].map((repository) => ({ repository, detail: SIGN_IN })),
        },
      ],
      warnings: [],
    });
    for (const [lacking, reason] of [
      [{ access: null }, "not-linked"],
      [{ access: "auto" }, "no-full-access"],
      [{ older: true }, "older"],
      [{ keeps: true }, "keeps-own"],
      [{ linked: {} }, "not-linked-back"],
      [{ linked: { [studio.environmentId]: "auto" } }, "not-linked-back"],
    ] as const) {
      const { stops } = yield* check({ ...all, ...lacking });
      assert.deepStrictEqual(
        stops.map((problem) => problem.reason),
        [reason],
      );
    }
  }),
);

it.live("names the repositories and computers that would be left behind", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* check({ reads: [APP], holds: [SITE], tower: true }), {
      stops: [],
      warnings: [
        {
          reason: "no-repository-access",
          repositories: [{ repository: SITE, detail: SIGN_IN }],
        },
        { reason: "no-checkout", repositories: [APP] },
        { reason: "computers-not-linked", computers: ["Tower"] },
      ],
    });
  }),
);
