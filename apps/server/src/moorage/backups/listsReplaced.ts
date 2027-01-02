import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** What to run once the lists were replaced under a running server. */
const Listeners = Context.Reference<Set<Effect.Effect<void>>>(
  "t3/moorage/backups/listsReplaced/Listeners",
  { defaultValue: () => new Set() },
);

/**
 * Runs `tell` after each restore, until the scope closes. Each store does this to say that
 * everything may have changed: a restore writes past it, and no change of its own says so.
 */
export const onListsReplaced = (tell: Effect.Effect<void>) =>
  Effect.flatMap(Listeners, (listeners) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(tell)),
      () => Effect.sync(() => listeners.delete(tell)),
    ),
  );

export const tellListsReplaced = Effect.flatMap(Listeners, (listeners) =>
  Effect.forEach([...listeners], (tell) => tell, { discard: true }),
);
