import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { CopySource } from "../copies/CopySender.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import { MainServerChoice, makeIsMainServer } from "../mainServer/MainServerChoice.ts";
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

const fromCopy = (copies: ReceivedCopies.ReceivedCopies["Service"]) => ({
  all: copies.read(MCP_SERVERS_COPY).pipe(
    Effect.flatMap((copy) =>
      copy === null
        ? Effect.succeed<GivenState>({ known: false, servers: [], byRepository: new Map() })
        : decodeMcpServersCopy(copy.body),
    ),
    Effect.mapError((cause) => new MoorageProductsUnavailableError({ operation: "read", cause })),
  ),
  changes: Stream.concat(Stream.make(undefined), copies.changes),
});

/** Where the storage did not open, projects keep the servers they have. */
const nothing = {
  all: Effect.fail(new MoorageProductsUnavailableError({ operation: "open" })),
  changes: Stream.empty,
};

/** The store on the main server, and its copy on every other. Which one this is can change. */
export const layer = Layer.effect(
  GivenServers,
  Effect.gen(function* () {
    const isMain = yield* makeIsMainServer;
    const choice = yield* Effect.serviceOption(MainServerChoice);
    const servers = yield* Effect.serviceOption(McpServerStore.McpServerStore);
    const products = yield* Effect.serviceOption(ProductStore.ProductStore);
    const copies = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
    const home =
      Option.isSome(servers) && Option.isSome(products)
        ? fromStores(servers.value, products.value)
        : nothing;
    const copied = Option.isSome(copies) ? fromCopy(copies.value) : nothing;
    return GivenServers.of({
      all: Effect.flatMap(isMain, (here) =>
        here
          ? home.all
          : Effect.zipWith(
              copied.all,
              home.all.pipe(Effect.orElseSucceed(() => ({ servers: [] }))),
              (given, own) => ({ ...given, unused: own.servers }),
            ),
      ),
      changes: Stream.mergeAll(
        [
          home.changes,
          copied.changes,
          Option.match(choice, { onNone: () => Stream.empty, onSome: ({ changes }) => changes }),
        ],
        { concurrency: "unbounded" },
      ),
    });
  }),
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
