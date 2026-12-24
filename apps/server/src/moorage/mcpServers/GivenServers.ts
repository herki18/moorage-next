import { McpServerName, McpServerTransport } from "@t3tools/contracts/agentTools";
import { MoorageMcpOwner, MoorageMcpSystem } from "@t3tools/contracts/moorageMcpServers";
import type { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProductStore from "../products/ProductStore.ts";
import * as McpServerStore from "./McpServerStore.ts";

/** A server of a Product or Project. It names its keys, without them. */
export const GivenMcpServer = Schema.Struct({
  owner: MoorageMcpOwner,
  name: McpServerName,
  transport: McpServerTransport,
  systems: Schema.optionalKey(Schema.Array(MoorageMcpSystem)),
});
export type GivenMcpServer = typeof GivenMcpServer.Type;

export interface GivenState {
  /** Every one there is, also where no repository gets it. */
  readonly servers: ReadonlyArray<GivenMcpServer>;
  /**
   * What the threads of each repository get, by its key as `repositoryKey` spells it: the Product's
   * servers its Project did not switch off, and the Project's own in place of one of the same name.
   */
  readonly byRepository: ReadonlyMap<string, ReadonlyArray<GivenMcpServer>>;
}

/** Where this computer learns which repository gets which servers. */
export class GivenServers extends Context.Service<
  GivenServers,
  {
    /** All at one moment. */
    readonly all: Effect.Effect<GivenState, MoorageProductsUnavailableError>;
    /** An event whenever `all` may have changed. */
    readonly changes: Stream.Stream<unknown, MoorageProductsUnavailableError>;
  }
>()("t3/moorage/mcpServers/GivenServers") {}

/** On the server that keeps Products: from its own store. */
export const layerHome = Layer.effect(
  GivenServers,
  Effect.gen(function* () {
    const servers = yield* McpServerStore.McpServerStore;
    const products = yield* ProductStore.ProductStore;
    return GivenServers.of({
      all: servers.all,
      // A Project that moved, was removed or has another repository changes it as a server does.
      changes: Stream.merge(servers.changes, products.changes),
    });
  }),
);
