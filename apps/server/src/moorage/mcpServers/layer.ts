import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import { keepsProducts } from "../products/home.ts";
import * as GivenServers from "./GivenServers.ts";
import * as ProjectMcpServers from "./ProjectMcpServers.ts";

/**
 * On the server that keeps Products. When its storage does not open, projects keep the servers
 * they have and the calls say why they can't answer.
 */
export const layer = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps
      ? ProjectMcpServers.layer.pipe(
          Layer.provide(GivenServers.layerHome),
          Layer.provide(MoorageDatabase.layer),
        )
      : Layer.empty,
  ),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The MCP servers of Products are off until the next start", { cause }),
    ),
  ),
);
