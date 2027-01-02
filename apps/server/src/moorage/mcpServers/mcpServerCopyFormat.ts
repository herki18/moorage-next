import { McpServerName, McpServerTransport } from "@t3tools/contracts/agentTools";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { MoorageMcpOwner, MoorageMcpSystem } from "@t3tools/contracts/moorageMcpServers";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { withoutKeys } from "./serverKeys.ts";

// Apart from GivenServers.ts: the server's descriptor names the kinds, and that file's services need
// the descriptor.

export const MCP_SERVERS_COPY = "mcp-servers";

/** A server of a Product or Project. It names its keys, without them. */
const GivenMcpServer = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  transport: McpServerTransport,
  systems: Schema.optionalKey(Schema.Array(MoorageMcpSystem)),
});
export type GivenMcpServer = typeof GivenMcpServer.Type;

export interface GivenState {
  /**
   * False on a computer that has no copy, as after its link ended. Its projects then get none, and
   * its keys stay for when the link is made again.
   */
  readonly known: boolean;
  /** Every one there is, also where no repository gets it. */
  readonly servers: ReadonlyArray<GivenMcpServer>;
  /**
   * What the threads of each repository get, by its key as `repositoryKey` spells it: the Product's
   * servers its Project did not switch off, and the Project's own in place of one of the same name.
   */
  readonly byRepository: ReadonlyMap<string, ReadonlyArray<GivenMcpServer>>;
  /** This computer's own, kept while another server is the main one: their keys stay too. */
  readonly unused?: ReadonlyArray<GivenMcpServer>;
}

const McpServersCopy = Schema.Struct({
  servers: Schema.Array(GivenMcpServer),
  /** By repository key: places in `servers`. */
  repositories: Schema.Record(Schema.String, Schema.Array(NonNegativeInt)),
});
const CopyJson = Schema.fromJsonString(McpServersCopy);
const encodeCopy = Schema.encodeEffect(CopyJson);
const decodeCopy = Schema.decodeEffect(CopyJson);

export class McpServersCopyInvalidError extends Schema.TaggedError<McpServersCopyInvalidError>()(
  "McpServersCopyInvalidError",
  {},
) {
  override get message(): string {
    return "The copy gives a repository an MCP server it does not hold.";
  }
}

/** The same state gives the same text, whatever order it was read in. No key gets into it. */
export const encodeMcpServersCopy = ({ servers, byRepository }: GivenState) =>
  encodeCopy({
    servers: servers.map((server) => ({ ...server, transport: withoutKeys(server.transport) })),
    repositories: Object.fromEntries(
      [...byRepository]
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, given]) => [
          key,
          given.map((server) => servers.indexOf(server)).toSorted((left, right) => left - right),
        ]),
    ),
  });

export const decodeMcpServersCopy = Effect.fn("mcpServerCopyFormat.decode")(function* (
  body: string,
): Effect.fn.Return<GivenState, McpServersCopyInvalidError | Schema.SchemaError> {
  const { servers, repositories } = yield* decodeCopy(body);
  const byRepository = new Map<string, ReadonlyArray<GivenMcpServer>>();
  for (const [key, places] of Object.entries(repositories)) {
    const given = places.flatMap((at) => servers[at] ?? []);
    if (given.length !== places.length) return yield* new McpServersCopyInvalidError();
    byRepository.set(key, given);
  }
  return { known: true, servers, byRepository };
});
