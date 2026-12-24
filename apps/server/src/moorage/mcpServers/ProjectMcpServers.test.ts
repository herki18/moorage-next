import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { McpServerTransport } from "@t3tools/contracts/agentTools";
import type { ApplicationProjectEvent } from "@t3tools/contracts/applicationEvent";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { MoorageMcpOwner } from "@t3tools/contracts/moorageMcpServers";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettingsService from "../../serverSettings.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as GivenServers from "./GivenServers.ts";
import * as McpServerStore from "./McpServerStore.ts";
import * as ProjectMcpServers from "./ProjectMcpServers.ts";

const layerNode = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const PERSON: MoorageWorkActor = { type: "person", name: null };
const PRODUCT = { kind: "product", slug: "wayfarer" } as const;
const APP = { kind: "project", slug: "app" } as const;

const identity = (canonicalKey: string): RepositoryIdentity => ({
  canonicalKey,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://${canonicalKey}.git`,
  },
});
const T3_APP = ProjectId.make("t3-app");
const T3_API = ProjectId.make("t3-api");
const T3_OTHER = ProjectId.make("t3-other");
const PROJECTS = [
  { projectId: T3_APP, workspaceRoot: "/app" },
  { projectId: T3_API, workspaceRoot: "/api" },
  { projectId: T3_OTHER, workspaceRoot: "/other" },
];

const AT = "2026-12-24T00:00:00.000Z";
const created = (projectId: ProjectId, workspaceRoot: string): ApplicationProjectEvent => ({
  sequence: 1,
  eventId: EventId.make(`created:${projectId}`),
  aggregateKind: "project",
  aggregateId: projectId,
  occurredAt: AT,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
  type: "project.created",
  payload: {
    projectId,
    title: projectId,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: AT,
    updatedAt: AT,
  },
});

const command = (name: string, ...args: ReadonlyArray<string>): McpServerTransport => ({
  type: "stdio",
  command: name,
  args,
  env: [],
});
const withToken = (value: string, url = "https://tracker.example/mcp"): McpServerTransport => ({
  type: "http",
  url,
  headers: [{ name: "Authorization", value, sensitive: true }],
});

const setup = Effect.gen(function* () {
  /** Folders whose repository can't be read for now. */
  const away = new Set<string>();
  const layerIdentities = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (cwd) =>
      away.has(cwd)
        ? Effect.fail(new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }))
        : Effect.succeed(identity(`github.com/example${cwd}`)),
  });
  const context = yield* Layer.build(
    ProjectMcpServers.layer.pipe(
      Layer.provide(GivenServers.layerHome),
      Layer.provideMerge(Layer.merge(McpServerStore.layer, ProductStore.layer)),
      Layer.provideMerge(Layer.fresh(ProductsDatabase.layerMemory)),
      Layer.provide(Layer.fresh(MoorageDatabase.layerMemory)),
      Layer.provide(layerIdentities),
      Layer.provideMerge(ProjectStore.layer),
      Layer.provideMerge(ServerSettingsService.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "moorage-mcp-test-" })),
    ),
  );
  return yield* Effect.gen(function* () {
    const products = yield* ProductStore.ProductStore;
    const store = yield* McpServerStore.McpServerStore;
    const applied = yield* ProjectMcpServers.ProjectMcpServers;
    const settings = yield* ServerSettingsService.ServerSettingsService;
    const { sql } = yield* ProductsDatabase.ProductsDatabase;
    yield* settings.start;
    const t3Projects = yield* ProjectStore.ProjectStoreV2;
    for (const { projectId, workspaceRoot } of PROJECTS)
      yield* t3Projects.apply(created(projectId, workspaceRoot));
    yield* products.addProduct({ name: "Wayfarer" });
    yield* products.addProject({ product: "wayfarer", repository: "github.com/example/app" });
    yield* products.addProject({ product: "wayfarer", repository: "github.com/example/api" });
    const write = (
      owner: MoorageMcpOwner,
      name: string,
      transport: McpServerTransport,
      expectedRevision = 0,
    ) => store.save({ owner, name, transport, expectedRevision }, PERSON);
    /** What the settings give a project, by name, once every change is applied. */
    const serversOf = Effect.fnUntraced(function* (id: ProjectId) {
      yield* applied.here;
      const { projectSettingsOverrides } = yield* settings.getSettings;
      return projectSettingsOverrides[id]?.mcpServers ?? {};
    });
    const commandOf = (id: ProjectId, name: string) =>
      Effect.map(serversOf(id), ({ [name]: server }) =>
        server?.transport?.type === "stdio" ? server.transport.command : undefined,
      );
    const tokenOf = (id: ProjectId, name: string) =>
      Effect.map(serversOf(id), ({ [name]: server }) =>
        server?.transport?.type === "http" ? server.transport.headers[0]?.value : undefined,
      );
    const statesOf = (owner: MoorageMcpOwner, name: string) =>
      Effect.map(applied.here, ({ servers }) =>
        Object.fromEntries(
          servers
            .find((server) => server.owner.slug === owner.slug && server.name === name)
            ?.projects.map(({ id, state }) => [id, state]) ?? [],
        ),
      );
    return {
      away,
      products,
      store,
      applied,
      settings,
      sql,
      write,
      serversOf,
      commandOf,
      tokenOf,
      statesOf,
    };
  }).pipe(Effect.provideContext(context));
});

describe("ProjectMcpServers", () => {
  it.effect("gives a Product's server to its Projects, and a Project's own in its place", () =>
    Effect.gen(function* () {
      const { store, write, commandOf, serversOf } = yield* setup;
      yield* write(PRODUCT, "docs", command("docs"));
      assert.equal(yield* commandOf(T3_APP, "docs"), "docs");
      assert.equal(yield* commandOf(T3_API, "docs"), "docs");
      assert.deepEqual(yield* serversOf(T3_OTHER), {});

      yield* write(APP, "docs", command("app-docs"));
      assert.equal(yield* commandOf(T3_APP, "docs"), "app-docs");
      assert.equal(yield* commandOf(T3_API, "docs"), "docs");

      yield* store.switch({ project: "api", name: "docs", on: false });
      assert.deepEqual(yield* serversOf(T3_API), {});
      yield* store.remove({ owner: APP, name: "docs", expectedRevision: 1 });
      assert.equal(yield* commandOf(T3_APP, "docs"), "docs");
    }).pipe(Effect.scoped, Effect.provide(layerNode)),
  );

  it.effect("leaves what a person has, changed or removed on this computer", () =>
    Effect.gen(function* () {
      const { applied, settings, store, write, commandOf, statesOf } = yield* setup;
      yield* settings.updateProjectMcpServer(T3_APP, "docs", {
        enabled: true,
        transport: command("mine"),
      });
      yield* write(PRODUCT, "docs", command("docs"));
      assert.equal(yield* commandOf(T3_APP, "docs"), "mine");
      assert.equal(yield* commandOf(T3_API, "docs"), "docs");
      assert.deepEqual(yield* statesOf(PRODUCT, "docs"), { [T3_APP]: "own", [T3_API]: "given" });

      yield* settings.updateProjectMcpServer(T3_API, "docs", null);
      yield* write(PRODUCT, "docs", command("docs", "--new"), 1);
      assert.equal(yield* commandOf(T3_API, "docs"), undefined);
      assert.deepEqual(yield* statesOf(PRODUCT, "docs"), { [T3_APP]: "own", [T3_API]: "removed" });

      yield* applied.putBack({ owner: PRODUCT, name: "docs", projectId: T3_API });
      assert.equal(yield* commandOf(T3_API, "docs"), "docs");
      yield* store.remove({ owner: PRODUCT, name: "docs", expectedRevision: 2 });
      assert.equal(yield* commandOf(T3_API, "docs"), undefined);
      assert.equal(yield* commandOf(T3_APP, "docs"), "mine");
    }).pipe(Effect.scoped, Effect.provide(layerNode)),
  );

  it.effect("asks for a key once per computer and never stores one with Products", () =>
    Effect.gen(function* () {
      const { applied, sql, write, serversOf, tokenOf, statesOf } = yield* setup;
      yield* write(PRODUCT, "tracker", withToken("Bearer typed-by-mistake"));
      const rows = yield* sql<{ readonly transport_json: string }>`SELECT * FROM mcp_servers`;
      assert.notInclude(String(rows[0]?.transport_json), "typed-by-mistake");
      assert.deepEqual(yield* serversOf(T3_APP), {});
      assert.deepEqual((yield* applied.here).servers[0]?.missingKeys, ["Authorization"]);

      const key = { owner: PRODUCT, name: "tracker", variable: "Authorization" };
      yield* applied.setKey({ ...key, value: "Bearer one" });
      assert.equal(yield* tokenOf(T3_APP, "tracker"), "Bearer one");
      assert.equal(yield* tokenOf(T3_API, "tracker"), "Bearer one");

      yield* write(PRODUCT, "tracker", withToken("", "https://tracker.example/v2"), 1);
      assert.equal(yield* tokenOf(T3_APP, "tracker"), "Bearer one");
      yield* applied.setKey({ ...key, value: "Bearer two" });
      assert.equal(yield* tokenOf(T3_API, "tracker"), "Bearer two");

      yield* applied.setKey({ ...key, value: "" });
      assert.deepEqual(yield* serversOf(T3_APP), {});
      assert.deepEqual(yield* statesOf(PRODUCT, "tracker"), {
        [T3_APP]: "waiting",
        [T3_API]: "waiting",
      });
    }).pipe(Effect.scoped, Effect.provide(layerNode)),
  );

  it.effect("keeps a project's servers while its repository can't be read", () =>
    Effect.gen(function* () {
      const { away, products, write, commandOf, statesOf } = yield* setup;
      yield* write(PRODUCT, "docs", command("docs"));
      assert.equal(yield* commandOf(T3_APP, "docs"), "docs");
      away.add("/app");
      assert.equal(yield* commandOf(T3_APP, "docs"), "docs");
      assert.deepEqual(yield* statesOf(PRODUCT, "docs"), { [T3_APP]: "given", [T3_API]: "given" });
      away.delete("/app");
      yield* products.removeProduct({ slug: "wayfarer", expectedRevision: 1 });
      assert.equal(yield* commandOf(T3_APP, "docs"), undefined);
    }).pipe(Effect.scoped, Effect.provide(layerNode)),
  );
});
