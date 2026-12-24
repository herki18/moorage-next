import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { keepsProducts } from "../products/home.ts";
import * as CopySender from "./CopySender.ts";

/**
 * The routes' `CopySender` for a connection's handlers, which are built after the routes and only
 * see what `ws.ts` hands on.
 */
export const connectionCopySender = Effect.map(
  Effect.serviceOption(CopySender.CopySender),
  Option.match({
    onNone: () => Layer.empty,
    onSome: (sender) => Layer.succeed(CopySender.CopySender, sender),
  }),
);

/** The handler of `moorage.copies.sent`. It answers also where nothing is sent. */
export const makeCopyRpcHandlers = Effect.gen(function* () {
  const sender = yield* Effect.serviceOption(CopySender.CopySender);
  const missing = new MoorageProductsUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  return {
    [WS_METHODS.moorageCopiesSent]: () =>
      Option.match(sender, {
        onNone: () => Effect.fail(missing),
        onSome: (service) => service.sent,
      }),
  };
});
