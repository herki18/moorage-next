import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layerReceived } from "../copies/layer.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as GivenServers from "./GivenServers.ts";
import * as ProjectMcpServers from "./ProjectMcpServers.ts";

/**
 * Where the storage did not open, projects keep the servers they have and the calls say why they
 * can't answer.
 */
export const layer = ProjectMcpServers.layer.pipe(
  Layer.provide(MoorageDatabase.layer),
  Layer.provide(GivenServers.layer),
  Layer.provide(layerReceived),
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The MCP servers of Products are off until the next start", { cause }),
    ),
  ),
);
