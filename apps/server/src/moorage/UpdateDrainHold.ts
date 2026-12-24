import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import * as MoorageDatabase from "./MoorageDatabase.ts";

/** Room for a slow shutdown, a long database copy and a rollback before held messages are too old. */
const GRACE = Duration.hours(2);

/**
 * Says across a restart that an update drain held messages, so the next server starts them by
 * itself. It is written when the drain begins, not at shutdown, because the launcher may kill a
 * server that closes slowly. It lives in moorage.sqlite, which a rolled-back update restores.
 */
export class UpdateDrainHold extends Context.Service<
  UpdateDrainHold,
  {
    /** Messages held by a drain that ends at `until` start by themselves on the next server. */
    readonly holdUntil: (until: DateTime.Utc) => Effect.Effect<void>;
    readonly release: Effect.Effect<void>;
    /** False once the drain is too long ago: a message must not surprise its sender days later. */
    readonly isHeld: Effect.Effect<boolean>;
  }
>()("t3/moorage/UpdateDrainHold") {}

const make = (sql: SqlClient.SqlClient) =>
  UpdateDrainHold.of({
    holdUntil: Effect.fn("UpdateDrainHold.holdUntil")(function* (until) {
      const heldUntil = DateTime.toEpochMillis(until) + Duration.toMillis(GRACE);
      yield* sql`
        INSERT INTO update_drain_hold (id, held_until) VALUES (1, ${heldUntil})
        ON CONFLICT (id) DO UPDATE SET held_until = excluded.held_until
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Messages held by the update may need sending by hand", { cause }),
        ),
      );
    }),
    release: sql`DELETE FROM update_drain_hold`.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not clear the update drain's hold", { cause }),
      ),
      Effect.asVoid,
      Effect.withSpan("UpdateDrainHold.release"),
    ),
    isHeld: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const rows = yield* sql`SELECT 1 FROM update_drain_hold WHERE held_until > ${now}`;
      return rows.length > 0;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read the update drain's hold", { cause }).pipe(
          Effect.as(false),
        ),
      ),
      Effect.withSpan("UpdateDrainHold.isHeld"),
    ),
  });

const layerOver = Layer.effect(
  UpdateDrainHold,
  Effect.map(MoorageDatabase.MoorageDatabase, ({ sql }) => make(sql)),
);

export const layerMemory = layerOver.pipe(Layer.provide(MoorageDatabase.layerMemory));

/** Without its storage the server still updates; held messages then wait to be sent by hand. */
export const layer = layerOver.pipe(
  Layer.provide(MoorageDatabase.layer),
  Layer.catchCause((cause) =>
    Layer.effect(
      UpdateDrainHold,
      Effect.as(
        Effect.logWarning("Messages held by an update will need sending by hand", { cause }),
        UpdateDrainHold.of({
          holdUntil: Effect.fn("UpdateDrainHold.holdUntil")(() => Effect.void),
          release: Effect.void,
          isHeld: Effect.succeed(false),
        }),
      ),
    ),
  ),
);
