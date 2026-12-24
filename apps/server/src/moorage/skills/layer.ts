import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import { keepsProducts } from "../products/home.ts";
import * as SkillLinks from "./github/SkillLinks.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillSource from "./SkillSource.ts";
import * as SkillStore from "./SkillStore.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

/** Kept on the same server as Products and apart from the rest of the storage. */
const layerHome = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps
      ? Layer.mergeAll(SkillMaterializer.layer, SkillLinks.layer).pipe(
          Layer.provideMerge(SkillSource.layerHome),
          Layer.provideMerge(SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layer))),
        )
      : Layer.empty,
  ),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The Skills storage did not open, so Skills is off until the next start", {
        cause,
      }),
    ),
  ),
);

/**
 * `ThreadSkills` is on every server and says so itself where there are none to give. Without Moorage
 * Next's own storage the threads only go without a record.
 */
export const layer = ThreadSkills.layer.pipe(
  Layer.provide(MoorageDatabase.layer.pipe(Layer.catchCause(() => Layer.empty))),
  Layer.provideMerge(layerHome),
);
