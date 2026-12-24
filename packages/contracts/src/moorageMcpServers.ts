import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { McpServerName, McpServerTransport } from "./agentTools.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { MoorageProductSlug, MoorageProductsUnavailableError } from "./moorageProducts.ts";
import { MoorageWorkActor } from "./moorageWork.ts";

export const MOORAGE_MCP_WS_METHODS = {
  moorageMcpSubscribe: "moorage.mcp.subscribe",
  moorageMcpGet: "moorage.mcp.get",
  moorageMcpSave: "moorage.mcp.save",
  moorageMcpRemove: "moorage.mcp.remove",
  moorageMcpSwitch: "moorage.mcp.switch",
  moorageMcpHere: "moorage.mcp.here",
  moorageMcpSetKey: "moorage.mcp.setKey",
  moorageMcpPutBack: "moorage.mcp.putBack",
} as const;

/** The Product or Project a server belongs to. */
export const MoorageMcpOwner = Schema.Struct({
  kind: Schema.Literals(["product", "project"]),
  slug: MoorageProductSlug,
});
export type MoorageMcpOwner = typeof MoorageMcpOwner.Type;

export const MoorageMcpSystem = Schema.Literals(["linux", "macos", "windows"]);
export type MoorageMcpSystem = typeof MoorageMcpSystem.Type;

/** One server as a person wrote it on a Product or Project. */
export const MoorageMcpServer = Schema.Struct({
  name: McpServerName,
  /**
   * A `sensitive` variable is only named here, always with an empty value: each computer keeps its
   * own key, and none is ever stored with Products or sent to another computer.
   */
  transport: McpServerTransport,
  /** The systems it works on, as a command may exist on one only. Absent for all. */
  systems: Schema.optionalKey(Schema.Array(MoorageMcpSystem)),
  /** Send it back with a change, so a newer one is not overwritten. */
  revision: PositiveInt,
  by: MoorageWorkActor,
  /** Epoch milliseconds. */
  at: NonNegativeInt,
});
export type MoorageMcpServer = typeof MoorageMcpServer.Type;

export const MoorageMcpServers = Schema.Struct({
  owner: MoorageMcpOwner,
  servers: Schema.Array(MoorageMcpServer),
  /** What a Project gets from its Product; empty for a Product. */
  inherited: Schema.Array(
    Schema.Struct({
      server: MoorageMcpServer,
      /** `replaced`: the Project has its own server of this name. */
      state: Schema.Literals(["on", "off", "replaced"]),
    }),
  ),
});
export type MoorageMcpServers = typeof MoorageMcpServers.Type;

export const MoorageMcpGetInput = Schema.Struct({ owner: MoorageMcpOwner });
export type MoorageMcpGetInput = typeof MoorageMcpGetInput.Type;

export const MoorageMcpSaveInput = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  transport: McpServerTransport,
  systems: Schema.optionalKey(Schema.Array(MoorageMcpSystem)),
  /** The `revision` the change was made from; 0 for a new server. */
  expectedRevision: NonNegativeInt,
});
export type MoorageMcpSaveInput = typeof MoorageMcpSaveInput.Type;

export const MoorageMcpRemoveInput = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  expectedRevision: PositiveInt,
});
export type MoorageMcpRemoveInput = typeof MoorageMcpRemoveInput.Type;

/** Whether a Project gets one of its Product's servers. */
export const MoorageMcpSwitchInput = Schema.Struct({
  project: MoorageProductSlug,
  name: McpServerName,
  on: Schema.Boolean,
});
export type MoorageMcpSwitchInput = typeof MoorageMcpSwitchInput.Type;

/**
 * How one T3 Code project on this computer stands to a server of its Product or Project.
 * `given`: it has it as written there. `waiting`: it gets it once this computer has its keys.
 * `own`: it had a server of this name before, or someone changed the given one here, so it keeps
 * that. `removed`: someone removed it here.
 */
export const MoorageMcpPlaceState = Schema.Literals(["given", "waiting", "own", "removed"]);
export type MoorageMcpPlaceState = typeof MoorageMcpPlaceState.Type;

export const MoorageMcpServerHere = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  /** False where its `systems` leave this computer out. */
  runs: Schema.Boolean,
  /** The names of the keys it needs that this computer does not have yet. */
  missingKeys: Schema.Array(TrimmedNonEmptyString),
  projects: Schema.Array(
    Schema.Struct({ id: ProjectId, title: Schema.String, state: MoorageMcpPlaceState }),
  ),
});
export type MoorageMcpServerHere = typeof MoorageMcpServerHere.Type;

/** What this computer does with the servers of Products and Projects. */
export const MoorageMcpHere = Schema.Struct({ servers: Schema.Array(MoorageMcpServerHere) });
export type MoorageMcpHere = typeof MoorageMcpHere.Type;

/** Keeps a key on the computer that is asked, for every project there that gets the server. */
export const MoorageMcpSetKeyInput = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  variable: TrimmedNonEmptyString,
  /** Empty forgets it. */
  value: Schema.String.check(Schema.isMaxLength(20_000)),
});
export type MoorageMcpSetKeyInput = typeof MoorageMcpSetKeyInput.Type;

/** Gives a project the server as written again, in place of its own or after a removal. */
export const MoorageMcpPutBackInput = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  projectId: ProjectId,
});
export type MoorageMcpPutBackInput = typeof MoorageMcpPutBackInput.Type;

/**
 * Sent once on subscribing and after each change; what shows servers then reads them again. Each
 * number is higher than the one before.
 */
export const MoorageMcpChange = Schema.Struct({ revision: NonNegativeInt });
export type MoorageMcpChange = typeof MoorageMcpChange.Type;

export class MoorageMcpNotFoundError extends Schema.TaggedError<MoorageMcpNotFoundError>()(
  "MoorageMcpNotFoundError",
  { owner: MoorageMcpOwner, server: Schema.optionalKey(McpServerName) },
) {
  override get message(): string {
    return this.server === undefined
      ? `This ${this.owner.kind} was removed somewhere else.`
      : `The server ${this.server} was removed somewhere else.`;
  }
}

export class MoorageMcpChangedError extends Schema.TaggedError<MoorageMcpChangedError>()(
  "MoorageMcpChangedError",
  { server: McpServerName },
) {
  override get message(): string {
    return `The server ${this.server} was changed somewhere else meanwhile, so yours is not saved.`;
  }
}

export class MoorageMcpNameTakenError extends Schema.TaggedError<MoorageMcpNameTakenError>()(
  "MoorageMcpNameTakenError",
  { server: McpServerName },
) {
  override get message(): string {
    return `There is a server named ${this.server} here already.`;
  }
}

const readError = Schema.Union([
  MoorageMcpNotFoundError,
  MoorageProductsUnavailableError,
  EnvironmentAuthorizationError,
]);
const changeError = Schema.Union([
  MoorageMcpNotFoundError,
  MoorageMcpChangedError,
  MoorageMcpNameTakenError,
  MoorageProductsUnavailableError,
  EnvironmentAuthorizationError,
]);

export const MoorageMcpRpcs = [
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpSubscribe, {
    payload: Schema.Struct({}),
    success: MoorageMcpChange,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
    stream: true,
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpGet, {
    payload: MoorageMcpGetInput,
    success: MoorageMcpServers,
    error: readError,
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpSave, {
    payload: MoorageMcpSaveInput,
    success: MoorageMcpServers,
    error: changeError,
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpRemove, {
    payload: MoorageMcpRemoveInput,
    success: MoorageMcpServers,
    error: changeError,
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpSwitch, {
    payload: MoorageMcpSwitchInput,
    success: MoorageMcpServers,
    error: changeError,
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpHere, {
    payload: Schema.Struct({}),
    success: MoorageMcpHere,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpSetKey, {
    payload: MoorageMcpSetKeyInput,
    success: MoorageMcpHere,
    error: readError,
  }),
  Rpc.make(MOORAGE_MCP_WS_METHODS.moorageMcpPutBack, {
    payload: MoorageMcpPutBackInput,
    success: MoorageMcpHere,
    error: readError,
  }),
] as const;
