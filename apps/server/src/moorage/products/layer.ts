import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ChangeGate from "../mainServer/ChangeGate.ts";
import * as McpServerStore from "../mcpServers/McpServerStore.ts";
import { keepsProducts } from "./home.ts";
import * as InstructionStore from "./InstructionStore.ts";
import * as ProductsDatabase from "./ProductsDatabase.ts";
import * as ProductStore from "./ProductStore.ts";

/**
 * The Products part, apart from the rest of Moorage Next's storage: when its database does not
 * open, the server starts without it and its calls say why, and the other way round.
 */
export const layer = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps
      ? Layer.mergeAll(ProductStore.layer, InstructionStore.layer, McpServerStore.layer).pipe(
          Layer.provide(ProductsDatabase.layer),
          Layer.merge(ChangeGate.layer),
        )
      : Layer.empty,
  ),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError(
        "The Products storage did not open, so Products are off until the next start",
        {
          cause,
        },
      ),
    ),
  ),
);
