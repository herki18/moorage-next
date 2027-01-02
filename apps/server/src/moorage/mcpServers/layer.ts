import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { layerReceived } from "../copies/layer.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as GivenServers from "./GivenServers.ts";
import * as McpServerStore from "./McpServerStore.ts";
import * as ProjectMcpServers from "./ProjectMcpServers.ts";

const layerApplying = ProjectMcpServers.layer.pipe(Layer.provide(MoorageDatabase.layer));

const layerHome = Layer.unwrap(
  Effect.gen(function* () {
    const servers = yield* Effect.serviceOption(McpServerStore.McpServerStore);
    const products = yield* Effect.serviceOption(ProductStore.ProductStore);
    if (Option.isNone(servers) || Option.isNone(products)) return Layer.empty;
    return layerApplying.pipe(
      Layer.provide(GivenServers.layerHome),
      Layer.provide(Layer.succeed(McpServerStore.McpServerStore, servers.value)),
      Layer.provide(Layer.succeed(ProductStore.ProductStore, products.value)),
    );
  }),
);

/** Every other server learns them from the copy that one sends. */
const layerLinked = Layer.unwrap(
  Effect.map(Effect.serviceOption(ReceivedCopies.ReceivedCopies), (received) =>
    Option.isNone(received)
      ? Layer.empty
      : layerApplying.pipe(
          Layer.provide(GivenServers.layerCopied),
          Layer.provide(Layer.succeed(ReceivedCopies.ReceivedCopies, received.value)),
        ),
  ),
).pipe(Layer.provide(layerReceived));

/**
 * Where the storage did not open, projects keep the servers they have and the calls say why they
 * can't answer.
 */
export const layer = Layer.merge(layerHome, layerLinked).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The MCP servers of Products are off until the next start", { cause }),
    ),
  ),
);
