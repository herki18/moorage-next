import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { CopySource } from "../copies/CopySender.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as ProductStore from "../products/ProductStore.ts";
import {
  decodeMcpServersCopy,
  encodeMcpServersCopy,
  type GivenState,
  MCP_SERVERS_COPY,
} from "./mcpServerCopyFormat.ts";
import * as McpServerStore from "./McpServerStore.ts";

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

const fromStores = (
  servers: McpServerStore.McpServerStore["Service"],
  products: ProductStore.ProductStore["Service"],
) => ({
  all: servers.all,
  // A Project that moved, was removed or has another repository changes it as a server does.
  changes: Stream.merge(servers.changes, products.changes),
});

/** On the server that keeps Products: from its own store. */
export const layerHome = Layer.effect(
  GivenServers,
  Effect.gen(function* () {
    return GivenServers.of(
      fromStores(yield* McpServerStore.McpServerStore, yield* ProductStore.ProductStore),
    );
  }),
);

/** On a linked computer: from the copy that server sends. */
export const layerCopied = Layer.effect(
  GivenServers,
  Effect.map(ReceivedCopies.ReceivedCopies, (copies) =>
    GivenServers.of({
      all: copies.read(MCP_SERVERS_COPY).pipe(
        Effect.flatMap((copy) =>
          copy === null
            ? Effect.succeed<GivenState>({ known: false, servers: [], byRepository: new Map() })
            : decodeMcpServersCopy(copy.body),
        ),
        Effect.mapError(
          (cause) => new MoorageProductsUnavailableError({ operation: "read", cause }),
        ),
      ),
      changes: Stream.concat(Stream.make(undefined), copies.changes),
    }),
  ),
);

/** What the server that keeps Products sends. None where their storage did not open. */
export const mcpServerCopySource = Effect.gen(function* () {
  const servers = yield* Effect.serviceOption(McpServerStore.McpServerStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  if (Option.isNone(servers) || Option.isNone(products)) return [];
  const { all, changes } = fromStores(servers.value, products.value);
  return [
    {
      kind: MCP_SERVERS_COPY,
      changes,
      body: all.pipe(
        Effect.flatMap(encodeMcpServersCopy),
        Effect.map((body) => ({ body, blobs: [] })),
      ),
      blob: () => Effect.succeed(null),
    } satisfies CopySource,
  ];
});
