import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as GivenServers from "./GivenServers.ts";
import * as McpServerStore from "./McpServerStore.ts";
import * as ProjectMcpServers from "./ProjectMcpServers.ts";

/**
 * On the server that keeps Products. Where their storage did not open, projects keep the servers
 * they have and the calls say why they can't answer.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const servers = yield* Effect.serviceOption(McpServerStore.McpServerStore);
    const products = yield* Effect.serviceOption(ProductStore.ProductStore);
    if (Option.isNone(servers) || Option.isNone(products)) return Layer.empty;
    return ProjectMcpServers.layer.pipe(
      Layer.provide(GivenServers.layerHome),
      Layer.provide(Layer.succeed(McpServerStore.McpServerStore, servers.value)),
      Layer.provide(Layer.succeed(ProductStore.ProductStore, products.value)),
      Layer.provide(MoorageDatabase.layer),
    );
  }),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The MCP servers of Products are off until the next start", { cause }),
    ),
  ),
);
