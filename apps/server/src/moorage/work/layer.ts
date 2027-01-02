import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorkDatabase from "./WorkDatabase.ts";
import * as WorkStore from "./WorkStore.ts";

/**
 * The Work part, opened on every server like Products and apart from the rest of the storage: when
 * its database does not open, the server starts without it, and Products and Artifacts stay on.
 */
export const layer = WorkStore.layer.pipe(
  Layer.provide(WorkDatabase.layer),
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError("The Work storage did not open, so Work is off until the next start", {
        cause,
      }),
    ),
  ),
);
