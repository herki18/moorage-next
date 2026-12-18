import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { keepsProducts } from "../products/home.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillStore from "./SkillStore.ts";

/**
 * The Skills part, kept on the same server as Products and apart from the rest of the storage:
 * when its database does not open, the server starts without it, and Products, Work, and Artifacts
 * stay on.
 */
export const layer = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) => {
    if (!keeps) return Layer.empty;
    const store = SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layer));
    return SkillMaterializer.layer.pipe(Layer.provideMerge(store));
  }),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The Skills storage did not open, so Skills is off until the next start", {
        cause,
      }),
    ),
  ),
);
