import { McpServerTransport } from "@t3tools/contracts/agentTools";
import {
  MoorageMcpChangedError,
  type MoorageMcpGetInput,
  MoorageMcpNameTakenError,
  MoorageMcpNotFoundError,
  type MoorageMcpOwner,
  type MoorageMcpRemoveInput,
  type MoorageMcpSaveInput,
  type MoorageMcpServer,
  type MoorageMcpServers,
  type MoorageMcpSwitchInput,
  MoorageMcpSystem,
} from "@t3tools/contracts/moorageMcpServers";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ChangeGate from "../mainServer/ChangeGate.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import type { GivenMcpServer, GivenState } from "./mcpServerCopyFormat.ts";
import { transportDigest, withoutKeys } from "./serverKeys.ts";

type ReadError = MoorageMcpNotFoundError | MoorageProductsUnavailableError;
type ChangeError = ReadError | MoorageMcpChangedError | MoorageMcpNameTakenError;

/** The MCP servers people wrote on Products and Projects. It holds no key of any of them. */
export class McpServerStore extends Context.Service<
  McpServerStore,
  {
    readonly get: (input: MoorageMcpGetInput) => Effect.Effect<MoorageMcpServers, ReadError>;
    /** Keys in it are dropped, so a caller that sends one by mistake never has it stored here. */
    readonly save: (
      input: MoorageMcpSaveInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<MoorageMcpServers, ChangeError>;
    readonly remove: (
      input: MoorageMcpRemoveInput,
    ) => Effect.Effect<MoorageMcpServers, ChangeError>;
    readonly switch: (input: MoorageMcpSwitchInput) => Effect.Effect<MoorageMcpServers, ReadError>;
    /** One event on subscribing, then one after each change. */
    readonly changes: Stream.Stream<void>;
    readonly all: Effect.Effect<GivenState, MoorageProductsUnavailableError>;
  }
>()("t3/moorage/mcpServers/McpServerStore") {}

interface ServerRow {
  readonly owner_kind: "product" | "project";
  readonly owner_slug: string;
  readonly name: string;
  readonly transport_json: string;
  readonly systems_json: string | null;
  readonly revision: number;
  readonly by_json: string;
  readonly at: number;
}

const TransportJson = Schema.fromJsonString(McpServerTransport);
const encodeTransport = Schema.encodeSync(TransportJson);
const decodeTransport = Schema.decodeSync(TransportJson);
const SystemsJson = Schema.fromJsonString(Schema.Array(MoorageMcpSystem));
const encodeSystems = Schema.encodeSync(SystemsJson);
const decodeSystems = Schema.decodeSync(SystemsJson);
const ActorJson = Schema.fromJsonString(MoorageWorkActor);
const encodeActor = Schema.encodeSync(ActorJson);
const decodeActor = Schema.decodeSync(ActorJson);

const serverOf = (row: ServerRow): MoorageMcpServer => ({
  name: row.name,
  transport: decodeTransport(row.transport_json),
  ...(row.systems_json === null ? {} : { systems: decodeSystems(row.systems_json) }),
  revision: row.revision,
  by: decodeActor(row.by_json),
  at: row.at,
});

const switchKey = (project: string, name: string) => JSON.stringify([project, name]);

const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
  new MoorageProductsUnavailableError({ operation, cause });
const paused = ({ to }: ChangeGate.ChangesPausedError) =>
  Effect.fail(new MoorageProductsUnavailableError({ operation: "write", movingTo: to }));

const make = Effect.gen(function* () {
  const gate = yield* ChangeGate.ChangeGate;
  const { sql } = yield* ProductsDatabase.ProductsDatabase;
  // Sliding: an app that reads slowly needs only to know that something changed.
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);

  /** The Product of a Project, or null for a Product. */
  const requireOwner = Effect.fnUntraced(function* (owner: MoorageMcpOwner) {
    const [row] = yield* owner.kind === "product"
      ? sql<{ readonly product: null }>`
          SELECT NULL AS product FROM products WHERE slug = ${owner.slug}
        `
      : sql<{ readonly product: string }>`
          SELECT product_slug AS product FROM projects WHERE slug = ${owner.slug}
        `;
    if (row === undefined) return yield* new MoorageMcpNotFoundError({ owner });
    return row.product;
  });

  const rowsOf = (owner: MoorageMcpOwner) => sql<ServerRow>`
    SELECT * FROM mcp_servers
    WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug} ORDER BY name
  `;
  const rowOf = (owner: MoorageMcpOwner, name: string) =>
    sql<ServerRow>`
      SELECT * FROM mcp_servers
      WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug} AND name = ${name}
    `.pipe(Effect.map(([row]) => row));
  const offIn = (project: string) =>
    sql<{ readonly name: string }>`
      SELECT name FROM mcp_servers_off WHERE project_slug = ${project}
    `.pipe(Effect.map((rows) => new Set(rows.map(({ name }) => name))));

  const read = Effect.fnUntraced(function* (owner: MoorageMcpOwner) {
    const product = yield* requireOwner(owner);
    const servers = (yield* rowsOf(owner)).map(serverOf);
    if (product === null) return { owner, servers, inherited: [] } satisfies MoorageMcpServers;
    const own = new Set(servers.map(({ name }) => name));
    const off = yield* offIn(owner.slug);
    const inherited = (yield* rowsOf({ kind: "product", slug: product })).map(serverOf);
    return {
      owner,
      servers,
      inherited: inherited.map((server) => ({
        server,
        state: own.has(server.name) ? "replaced" : off.has(server.name) ? "off" : "on",
      })),
    } satisfies MoorageMcpServers;
  });

  const reading = <A, E>(body: Effect.Effect<A, E | SqlError.SqlError>) =>
    sql
      .withTransaction(body)
      .pipe(
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("read")(cause))),
      );

  /** Commits, then tells the apps and this computer's projects unless the body changed nothing. */
  const committing = <A, E>(
    body: Effect.Effect<{ readonly value: A; readonly news: boolean }, E | SqlError.SqlError>,
  ) =>
    gate.change(sql.withTransaction(body)).pipe(
      Effect.tap(({ news }) => (news ? PubSub.publish(changed, undefined) : Effect.void)),
      Effect.map(({ value }) => value),
      Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("write")(cause))),
      Effect.catchIf(ChangeGate.isChangesPaused, paused),
      Effect.uninterruptible,
    );

  const save: McpServerStore["Service"]["save"] = Effect.fn("McpServerStore.save")(
    function* (input, by) {
      const { owner, name, expectedRevision } = input;
      const transport = withoutKeys(input.transport);
      // Every system and none chosen both mean that nothing is left out.
      const systems = [...new Set(input.systems ?? [])].toSorted();
      const systemsJson =
        systems.length === 0 || systems.length === MoorageMcpSystem.literals.length
          ? null
          : encodeSystems(systems);
      const at = yield* Clock.currentTimeMillis;
      return yield* committing(
        Effect.gen(function* () {
          yield* requireOwner(owner);
          const before = yield* rowOf(owner, name);
          if (before === undefined && expectedRevision > 0)
            return yield* new MoorageMcpNotFoundError({ owner, server: name });
          if (before !== undefined && expectedRevision === 0)
            return yield* new MoorageMcpNameTakenError({ server: name });
          if (before !== undefined && before.revision !== expectedRevision)
            return yield* new MoorageMcpChangedError({ server: name });
          const news =
            before === undefined ||
            before.systems_json !== systemsJson ||
            transportDigest(decodeTransport(before.transport_json)) !== transportDigest(transport);
          if (news) {
            yield* sql`
              INSERT OR REPLACE INTO mcp_servers ${sql.insert({
                owner_kind: owner.kind,
                owner_slug: owner.slug,
                name,
                transport_json: encodeTransport(transport),
                systems_json: systemsJson,
                revision: (before?.revision ?? 0) + 1,
                by_json: encodeActor(by),
                at,
              })}
            `;
          }
          return { value: yield* read(owner), news };
        }),
      );
    },
  );

  const remove: McpServerStore["Service"]["remove"] = Effect.fn("McpServerStore.remove")(
    ({ owner, name, expectedRevision }) =>
      committing(
        Effect.gen(function* () {
          yield* requireOwner(owner);
          const row = yield* rowOf(owner, name);
          if (row === undefined) return yield* new MoorageMcpNotFoundError({ owner, server: name });
          if (row.revision !== expectedRevision)
            return yield* new MoorageMcpChangedError({ server: name });
          yield* sql`
            DELETE FROM mcp_servers
            WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug} AND name = ${name}
          `;
          return { value: yield* read(owner), news: true };
        }),
      ),
  );

  const switchOne: McpServerStore["Service"]["switch"] = Effect.fn("McpServerStore.switch")(
    ({ project, name, on }) =>
      committing(
        Effect.gen(function* () {
          const owner = { kind: "project", slug: project } as const;
          const product = yield* requireOwner(owner);
          if (
            product === null ||
            (yield* rowOf({ kind: "product", slug: product }, name)) === undefined
          )
            return yield* new MoorageMcpNotFoundError({ owner, server: name });
          const wasOn = !(yield* offIn(project)).has(name);
          if (on)
            yield* sql`
              DELETE FROM mcp_servers_off WHERE project_slug = ${project} AND name = ${name}
            `;
          else
            yield* sql`
              INSERT OR IGNORE INTO mcp_servers_off (project_slug, name) VALUES (${project}, ${name})
            `;
          return { value: yield* read(owner), news: wasOn !== on };
        }),
      ),
  );

  const all: McpServerStore["Service"]["all"] = reading(
    Effect.gen(function* () {
      const rows = yield* sql<ServerRow>`
        SELECT * FROM mcp_servers ORDER BY name, owner_kind, owner_slug
      `;
      const servers = rows.map((row): GivenMcpServer => {
        const { name, transport, systems } = serverOf(row);
        return {
          owner: { kind: row.owner_kind, slug: row.owner_slug },
          name,
          transport,
          ...(systems === undefined ? {} : { systems }),
        };
      });
      const byRepository = new Map<string, ReadonlyArray<GivenMcpServer>>();
      if (servers.length === 0) return { known: true, servers, byRepository };
      const off = new Set(
        (yield* sql<{ readonly project_slug: string; readonly name: string }>`
          SELECT project_slug, name FROM mcp_servers_off
        `).map((row) => switchKey(row.project_slug, row.name)),
      );
      const projects = yield* sql<{
        readonly slug: string;
        readonly repository_key: string;
        readonly product_slug: string;
      }>`SELECT slug, repository_key, product_slug FROM projects`;
      for (const project of projects) {
        const given = new Map<string, GivenMcpServer>();
        for (const server of servers)
          if (
            server.owner.kind === "product" &&
            server.owner.slug === project.product_slug &&
            !off.has(switchKey(project.slug, server.name))
          )
            given.set(server.name, server);
        for (const server of servers)
          if (server.owner.kind === "project" && server.owner.slug === project.slug)
            given.set(server.name, server);
        if (given.size > 0) byRepository.set(project.repository_key, [...given.values()]);
      }
      return { known: true, servers, byRepository };
    }),
  ).pipe(Effect.withSpan("McpServerStore.all"));

  return McpServerStore.of({
    get: Effect.fn("McpServerStore.get")(({ owner }) => reading(read(owner))),
    save,
    remove,
    switch: switchOne,
    changes: Stream.unwrap(
      Effect.map(PubSub.subscribe(changed), (subscription) =>
        Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)),
      ),
    ),
    all,
  });
});

export const layer = Layer.effect(McpServerStore, make).pipe(Layer.provide(ChangeGate.layer));
