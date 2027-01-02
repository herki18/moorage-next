import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { layerReceived } from "../copies/layer.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillLinks from "./github/SkillLinks.ts";
import * as LocalSkills from "./LocalSkills.ts";
import * as PersonWords from "./PersonWords.ts";
import { layerCopied } from "./skillCopy.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillSource from "./SkillSource.ts";
import * as SkillStore from "./SkillStore.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

const withoutIt = Layer.catchCause((cause) =>
  Layer.effectDiscard(
    Effect.logError("The Skills storage did not open, so Skills is off until the next start", {
      cause,
    }),
  ),
);

/** Kept on the same server as Products and apart from the rest of the storage. */
const layerHome = Layer.unwrap(
  Effect.map(Effect.serviceOption(ProductStore.ProductStore), (products) =>
    Option.isNone(products)
      ? Layer.empty
      : Layer.mergeAll(SkillMaterializer.layer, SkillLinks.layer, LocalSkills.layer).pipe(
          Layer.provideMerge(SkillSource.layerHome),
          Layer.provideMerge(SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layer))),
          Layer.provide(Layer.succeed(ProductStore.ProductStore, products.value)),
        ),
  ),
).pipe(withoutIt);

/** Every other server reads them from the copy that one sends. */
const layerLinked = Layer.unwrap(
  Effect.map(Effect.serviceOption(ReceivedCopies.ReceivedCopies), (received) =>
    Option.isNone(received)
      ? Layer.empty
      : SkillMaterializer.layer.pipe(
          Layer.provideMerge(layerCopied),
          Layer.provide(Layer.succeed(ReceivedCopies.ReceivedCopies, received.value)),
        ),
  ),
).pipe(Layer.provide(layerReceived), withoutIt);

/**
 * `ThreadSkills` is on every server and says so itself where there are none to give. Without Moorage
 * Next's own storage the threads only go without a record.
 */
export const layer = ThreadSkills.layer.pipe(
  Layer.provide(MoorageDatabase.layer.pipe(Layer.catchCause(() => Layer.empty))),
  Layer.provideMerge(Layer.mergeAll(layerHome, layerLinked, PersonWords.layer)),
);
