import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageMcpHere,
  MoorageMcpNotFoundError,
  type MoorageMcpOwner,
  type MoorageMcpPutBackInput,
  type MoorageMcpServerHere,
  type MoorageMcpSetKeyInput,
  type MoorageMcpSystem,
} from "@t3tools/contracts/moorageMcpServers";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as McpClientOAuth from "../../mcp/McpClientOAuth.ts";
import { expandEnvironmentReferences } from "../../mcp/mcpEnvironmentReferences.ts";
import * as McpGateway from "../../mcp/McpGateway.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettingsService from "../../serverSettings.ts";
import { copyDigest } from "../copies/copyDigest.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { checkoutKey } from "../products/repository.ts";
import * as GivenServers from "./GivenServers.ts";
import type { GivenMcpServer, GivenState } from "./mcpServerCopyFormat.ts";
import { keyNames, transportDigest } from "./serverKeys.ts";
import { type Placed, settle } from "./settle.ts";

/**
 * Gives the T3 Code projects on this computer the MCP servers of their Products and Projects, as
 * servers of the project in T3 Code's own settings. T3 Code then starts them, keeps their keys and
 * signs in to them as it does with any other.
 */
export class ProjectMcpServers extends Context.Service<
  ProjectMcpServers,
  {
    /** How every project here stands to them, after giving each what it is to have. */
    readonly here: Effect.Effect<MoorageMcpHere, MoorageProductsUnavailableError>;
    readonly setKey: (
      input: MoorageMcpSetKeyInput,
    ) => Effect.Effect<MoorageMcpHere, MoorageMcpNotFoundError | MoorageProductsUnavailableError>;
    readonly putBack: (
      input: MoorageMcpPutBackInput,
    ) => Effect.Effect<MoorageMcpHere, MoorageMcpNotFoundError | MoorageProductsUnavailableError>;
    /** An event whenever `here` may have changed, also by a server that still waits for its key. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/moorage/mcpServers/ProjectMcpServers") {}

interface PlacedRow extends Placed {
  readonly project_id: string;
  readonly name: string;
  readonly owner_kind: "product" | "project";
  readonly owner_slug: string;
}

interface KeyRow {
  readonly owner_kind: "product" | "project";
  readonly owner_slug: string;
  readonly name: string;
  readonly variable: string;
}

/** A burst of changes costs one round. */
const CHANGES_SETTLE = Duration.millis(300);
/** Nothing announces a new project or folder to this part, so it looks for them. */
const LOOK_FOR_PROJECTS = Duration.seconds(5);

const idOf = ({ kind, slug }: MoorageMcpOwner, name: string) => JSON.stringify([kind, slug, name]);
const keyIdOf = (owner: MoorageMcpOwner, name: string, variable: string) =>
  JSON.stringify([owner.kind, owner.slug, name, variable]);
/** A slug can be longer than a file name may be, so the secret's name is a digest. */
const secretName = (owner: MoorageMcpOwner, name: string, variable: string) =>
  `moorage-mcp-${copyDigest(keyIdOf(owner, name, variable))}`;

const systemOf = (platform: NodeJS.Platform): MoorageMcpSystem =>
  platform === "win32" ? "windows" : platform === "darwin" ? "macos" : "linux";

const isUnavailable = Schema.is(MoorageProductsUnavailableError);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const given = yield* GivenServers.GivenServers;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const system = systemOf(yield* HostProcess.Platform);
  const environment = yield* HostProcess.Environment;
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const one = yield* Semaphore.make(1);
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);

  /** This computer's keys, by server; those of servers that are gone are forgotten. */
  const keysOf = Effect.fnUntraced(function* ({ known: complete, servers, unused }: GivenState) {
    const known = new Set(
      [...servers, ...(unused ?? [])].flatMap(({ owner, name, transport }) =>
        keyNames(transport).map((variable) => keyIdOf(owner, name, variable)),
      ),
    );
    const keys = new Map<string, Map<string, string>>();
    for (const row of yield* sql<KeyRow>`SELECT * FROM mcp_server_keys`) {
      const owner = { kind: row.owner_kind, slug: row.owner_slug };
      const id = idOf(owner, row.name);
      const secret = secretName(owner, row.name, row.variable);
      if (!known.has(keyIdOf(owner, row.name, row.variable))) {
        if (!complete) continue;
        yield* secrets.remove(secret);
        yield* sql`
          DELETE FROM mcp_server_keys WHERE owner_kind = ${row.owner_kind}
            AND owner_slug = ${row.owner_slug} AND name = ${row.name} AND variable = ${row.variable}
        `;
        continue;
      }
      const value = yield* secrets.get(secret);
      if (Option.isNone(value)) continue;
      const held = keys.get(id) ?? new Map<string, string>();
      keys.set(id, held.set(row.variable, decoder.decode(value.value)));
    }
    return keys;
  });

  /** The servers a project's folders ask for, or none when their repositories can't be read now. */
  const wantedIn = (project: ProjectStore.ProjectRow, byRepository: GivenState["byRepository"]) =>
    Effect.forEach(
      [...new Set([project.workspaceRoot, ...project.trackedFolders.map(({ path }) => path)])],
      (folder) =>
        Effect.map(identities.resolve(folder), (identity) =>
          identity === null ? [] : (byRepository.get(checkoutKey(identity)) ?? []),
        ),
    ).pipe(
      Effect.map((found) => {
        const wanted = new Map<string, GivenMcpServer>();
        // The project's own folder comes first, so its server wins over another folder's.
        for (const server of found.flat())
          if (
            !wanted.has(server.name) &&
            (server.systems === undefined || server.systems.includes(system))
          )
            wanted.set(server.name, server);
        return wanted;
      }),
      Effect.option,
    );

  const forget = (projectId: string, name: string) =>
    sql`DELETE FROM placed_mcp_servers WHERE project_id = ${projectId} AND name = ${name}`;
  const remember = (
    projectId: string,
    name: string,
    owner: MoorageMcpOwner,
    { state, given: digest, held }: Placed,
  ) =>
    sql`
      INSERT OR REPLACE INTO placed_mcp_servers ${sql.insert({
        project_id: projectId,
        name,
        owner_kind: owner.kind,
        owner_slug: owner.slug,
        state,
        given: digest,
        held,
      })}
    `;

  /** T3 Code keeps a sign-in by a server's name and address, for every project that has it. */
  const endSignIns = Effect.fnUntraced(function* (
    left: ReadonlyArray<ResolvedMcpServer>,
    { mcpServers, projectSettingsOverrides }: ServerSettings,
  ) {
    if (left.length === 0 || Option.isNone(oauth)) return;
    const addressOf = (server: ResolvedMcpServer) => {
      const [expanded] = expandEnvironmentReferences([server], (name) => environment[name]).servers;
      return expanded?.transport.type === "http" ? expanded.transport.url : undefined;
    };
    for (const server of left) {
      const address = addressOf(server);
      if (address === undefined || server.transport.type !== "http") continue;
      const others = [
        mcpServers,
        ...Object.values(projectSettingsOverrides).map((entry) => entry?.mcpServers),
      ];
      const inUse = others.some((servers) => {
        const transport = servers?.[server.name]?.transport;
        return transport !== undefined && addressOf({ name: server.name, transport }) === address;
      });
      if (inUse) continue;
      yield* oauth.value
        .signOut({ ...server, transport: { ...server.transport, url: address } })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not end the sign-in of an MCP server that is gone.", {
              server: server.name,
              cause,
            }),
          ),
        );
      if (Option.isSome(gateway)) yield* gateway.value.serverChanged(server.name);
    }
  });

  /** One pass over every project. It writes only what differs, so a pass too many costs nothing. */
  const round = Effect.fn("ProjectMcpServers.round")(function* (
    asked: {
      /** The server whose keys were just set or forgotten. */
      readonly keysFirst?: string;
      readonly putBack?: MoorageMcpPutBackInput;
    } = {},
  ) {
    const state = yield* given.all;
    const { servers, byRepository } = state;
    const rows = yield* sql<PlacedRow>`SELECT * FROM placed_mcp_servers`;
    const keys = yield* keysOf(state);
    const shown = new Map<string, Array<MoorageMcpServerHere["projects"][number]>>();
    if (servers.length === 0 && rows.length === 0) return { servers: [] } satisfies MoorageMcpHere;
    const live = yield* projects.list();
    let current: ServerSettings = yield* settings.getSettings;
    let news = false;
    /** Servers that left a project or its address there, whose sign-in may now belong to nothing. */
    const left: Array<ResolvedMcpServer> = [];

    for (const project of live) {
      const id: ProjectId = project.projectId;
      const placedHere = new Map(
        rows.flatMap((row) => (row.project_id === id ? [[row.name, row] as const] : [])),
      );
      const show = (owner: MoorageMcpOwner, name: string, state: Placed["state"] | "waiting") => {
        const entries = shown.get(idOf(owner, name)) ?? [];
        entries.push({ id, title: project.title, state });
        shown.set(idOf(owner, name), entries);
      };
      const found = yield* wantedIn(project, byRepository);
      if (Option.isNone(found)) {
        // Its disk may be away for a moment. What it has stays until its repository can be read.
        for (const row of placedHere.values())
          show({ kind: row.owner_kind, slug: row.owner_slug }, row.name, row.state);
        continue;
      }
      const wanted = found.value;
      for (const name of new Set([...wanted.keys(), ...placedHere.keys()])) {
        const server = wanted.get(name);
        const row = placedHere.get(name);
        const { putBack } = asked;
        const back =
          server !== undefined &&
          putBack !== undefined &&
          putBack.projectId === id &&
          idOf(putBack.owner, putBack.name) === idOf(server.owner, name);
        const entry = current.projectSettingsOverrides[id]?.mcpServers?.[name];
        const next = settle({
          wanted: server?.transport,
          keys: (server && keys.get(idOf(server.owner, name))) ?? new Map(),
          keysFirst: server !== undefined && asked.keysFirst === idOf(server.owner, name),
          entry: back ? undefined : entry,
          placed: back ? undefined : row,
        });
        const written = yield* Effect.gen(function* () {
          if (next.write === "nothing") {
            const { placed } = next;
            if (placed === null || server === undefined) {
              if (row !== undefined) yield* forget(id, name);
            } else if (
              row === undefined ||
              row.state !== placed.state ||
              row.given !== placed.given ||
              row.held !== placed.held ||
              row.owner_kind !== server.owner.kind ||
              row.owner_slug !== server.owner.slug
            ) {
              yield* remember(id, name, server.owner, placed);
              news = true;
            }
            return next.waiting ? "waiting" : placed?.state;
          }
          news = true;
          const before = entry?.transport;
          const leaves =
            before?.type === "http" &&
            (next.write === "removal" ||
              next.transport.type !== "http" ||
              next.transport.url !== before.url);
          if (leaves) left.push({ name, transport: before });
          if (next.write === "removal") {
            // Switched off here, it was also a no to this computer's own server of that name.
            const off = entry?.enabled === false && Object.hasOwn(current.mcpServers, name);
            current = yield* settings.updateProjectMcpServer(
              id,
              name,
              off ? { enabled: false } : null,
            );
            yield* forget(id, name);
            return next.waiting ? "waiting" : undefined;
          }
          current = yield* settings.updateProjectMcpServer(id, name, {
            enabled: entry?.enabled ?? true,
            transport: next.transport,
          });
          const now = current.projectSettingsOverrides[id]?.mcpServers?.[name]?.transport;
          yield* remember(id, name, server!.owner, {
            state: "given",
            given: transportDigest(server!.transport),
            held: now === undefined ? "" : transportDigest(now),
          });
          return "given" as const;
        }).pipe(
          // One project whose settings can't be written must not keep the others from theirs.
          Effect.catch((cause) =>
            Effect.logWarning("Could not give a project an MCP server of its Product.", {
              projectId: id,
              server: name,
              cause,
            }).pipe(Effect.as(row?.state)),
          ),
        );
        if (server !== undefined && written !== undefined) show(server.owner, name, written);
      }
    }

    yield* endSignIns(left, current);
    const ids = new Set<string>(live.map(({ projectId }) => projectId));
    for (const row of rows) if (!ids.has(row.project_id)) yield* forget(row.project_id, row.name);
    if (news) yield* PubSub.publish(changed, undefined);
    return {
      servers: servers.map(({ owner, name, transport, systems }) => ({
        owner,
        name,
        runs: systems === undefined || systems.includes(system),
        missingKeys: keyNames(transport).filter(
          (variable) => !keys.get(idOf(owner, name))?.has(variable),
        ),
        projects: shown.get(idOf(owner, name)) ?? [],
      })),
    } satisfies MoorageMcpHere;
  });

  const unreadable = (operation: "read" | "write") => (cause: unknown) =>
    isUnavailable(cause) ? cause : new MoorageProductsUnavailableError({ operation, cause });

  const requireServer = Effect.fnUntraced(function* (owner: MoorageMcpOwner, name: string) {
    const { servers } = yield* given.all;
    const server = servers.find(
      (candidate) => idOf(candidate.owner, candidate.name) === idOf(owner, name),
    );
    return server ?? (yield* new MoorageMcpNotFoundError({ owner, server: name }));
  });

  const setKey: ProjectMcpServers["Service"]["setKey"] = Effect.fn("ProjectMcpServers.setKey")(
    function* ({ owner, name, variable, value }) {
      const { transport } = yield* requireServer(owner, name);
      if (!keyNames(transport).includes(variable))
        return yield* new MoorageMcpNotFoundError({ owner, server: name });
      const secret = secretName(owner, name, variable);
      return yield* one
        .withPermits(1)(
          Effect.gen(function* () {
            if (value === "") {
              yield* secrets.remove(secret);
              yield* sql`
              DELETE FROM mcp_server_keys WHERE owner_kind = ${owner.kind}
                AND owner_slug = ${owner.slug} AND name = ${name} AND variable = ${variable}
            `;
            } else {
              yield* sql`
              INSERT OR IGNORE INTO mcp_server_keys
              ${sql.insert({ owner_kind: owner.kind, owner_slug: owner.slug, name, variable })}
            `;
              yield* secrets.set(secret, encoder.encode(value));
            }
            const here = yield* round({ keysFirst: idOf(owner, name) });
            yield* PubSub.publish(changed, undefined);
            return here;
          }),
        )
        .pipe(Effect.mapError(unreadable("write")));
    },
  );

  const putBack: ProjectMcpServers["Service"]["putBack"] = Effect.fn("ProjectMcpServers.putBack")(
    function* (input) {
      yield* requireServer(input.owner, input.name);
      return yield* one
        .withPermits(1)(round({ putBack: input }))
        .pipe(Effect.mapError(unreadable("write")));
    },
  );

  const wake = yield* Queue.sliding<void>(1);
  const poke = () => Queue.offer(wake, undefined);
  /** What of the settings a round reads: anything else that changes there is no reason for one. */
  const serversIn = ({ projectSettingsOverrides }: ServerSettings) =>
    JSON.stringify(
      Object.entries(projectSettingsOverrides).map(([id, entry]) => [
        id,
        Object.entries(entry?.mcpServers ?? {}).map(([name, { transport }]) => [
          name,
          transport === undefined ? null : transportDigest(transport),
        ]),
      ]),
    );
  const foldersOf = Effect.map(projects.list(), (rows) =>
    JSON.stringify(
      rows.map((row) => [
        row.projectId,
        row.workspaceRoot,
        row.trackedFolders.map(({ path }) => path),
      ]),
    ),
  );
  yield* forkParked(Stream.runForEach(given.changes, poke).pipe(Effect.ignoreCause({ log: true })));
  yield* forkParked(
    settings.streamChanges.pipe(
      Stream.map(serversIn),
      Stream.changes,
      Stream.runForEach(poke),
      Effect.ignoreCause({ log: true }),
    ),
  );
  yield* forkParked(
    Stream.fromEffectSchedule(
      foldersOf.pipe(Effect.orElseSucceed(() => "")),
      Schedule.spaced(LOOK_FOR_PROJECTS),
    ).pipe(Stream.changes, Stream.runForEach(poke)),
  );
  yield* forkParked(
    Queue.take(wake).pipe(
      Effect.andThen(Effect.sleep(CHANGES_SETTLE)),
      Effect.andThen(one.withPermits(1)(round())),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not give the projects their Products' MCP servers.", { cause }),
      ),
      Effect.forever,
    ),
  );

  return ProjectMcpServers.of({
    here: one
      .withPermits(1)(round())
      .pipe(Effect.mapError(unreadable("read")), Effect.withSpan("ProjectMcpServers.here")),
    setKey,
    putBack,
    changes: Stream.merge(
      given.changes.pipe(
        Stream.map(() => undefined),
        Stream.ignoreCause({ log: true }),
      ),
      Stream.fromPubSub(changed),
    ),
  });
});

export const layer = Layer.effect(ProjectMcpServers, make);
