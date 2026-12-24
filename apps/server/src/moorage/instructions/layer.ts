import * as Layer from "effect/Layer";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductsLayer from "../products/layer.ts";
import * as ThreadInstructions from "./ThreadInstructions.ts";

/**
 * On every server, also one that keeps no Products. Moorage Next's own storage says why it did not
 * open where the artifacts need it; here the threads only go without a record.
 */
export const layer = ThreadInstructions.layer.pipe(
  Layer.provide(ProductsLayer.layer),
  Layer.provide(MoorageDatabase.layer.pipe(Layer.catchCause(() => Layer.empty))),
);
