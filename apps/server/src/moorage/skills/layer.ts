import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { layerReceived } from "../copies/layer.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillLinks from "./github/SkillLinks.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as PersonWords from "./PersonWords.ts";
import { layerSource } from "./skillCopy.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillStore from "./SkillStore.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

const withoutIt = Layer.catchCause((cause) =>
  Layer.effectDiscard(
    Effect.logError("The Skills storage did not open, so Skills is off until the next start", {
      cause,
    }),
  ),
);

/**
 * Apart from the rest of the storage. Every server opens it, as it does Products, and gives its
 * threads the skills of the main server from wherever those are then.
 */
const layerKept = Layer.unwrap(
  Effect.map(Effect.serviceOption(ProductStore.ProductStore), (products) =>
    Option.isNone(products)
      ? Layer.empty
      : Layer.merge(SkillLinks.layer, LocalSkills.layer).pipe(
          Layer.provideMerge(SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layer))),
          Layer.provide(Layer.succeed(ProductStore.ProductStore, products.value)),
        ),
  ),
).pipe(withoutIt);

const layerGiven = SkillMaterializer.layer.pipe(
  Layer.provideMerge(layerSource),
  Layer.provideMerge(layerKept),
  Layer.provide(layerReceived),
  withoutIt,
);

/**
 * `ThreadSkills` is on every server and says so itself where there are none to give. Without Moorage
 * Next's own storage the threads only go without a record.
 */
export const layer = ThreadSkills.layer.pipe(
  Layer.provide(MoorageDatabase.layer.pipe(Layer.catchCause(() => Layer.empty))),
  Layer.provideMerge(Layer.merge(layerGiven, PersonWords.layer)),
);
