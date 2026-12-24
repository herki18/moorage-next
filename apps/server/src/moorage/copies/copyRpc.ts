import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { keepsProducts } from "../products/home.ts";
import * as CopySender from "./CopySender.ts";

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
