import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { keepsProducts } from "../products/home.ts";
import * as Backups from "./Backups.ts";

/** The routes' `Backups` for a connection's handlers, which only see what `ws.ts` hands on. */
export const connectionBackups = Effect.map(
  Effect.serviceOption(Backups.Backups),
  Option.match({
    onNone: () => Layer.empty,
    onSome: (backups) => Layer.succeed(Backups.Backups, backups),
  }),
);

/** The handler of `moorage.backups.status`. It answers also where none are made. */
export const makeBackupRpcHandlers = Effect.gen(function* () {
  const backups = yield* Effect.serviceOption(Backups.Backups);
  const missing = new MoorageProductsUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  return {
    [WS_METHODS.moorageBackupsStatus]: () =>
      Option.match(backups, {
        onNone: () => Effect.fail(missing),
        onSome: ({ status }) =>
          status.pipe(
            Effect.mapError(
              (cause) => new MoorageProductsUnavailableError({ operation: "read", cause }),
            ),
          ),
      }),
  };
});
