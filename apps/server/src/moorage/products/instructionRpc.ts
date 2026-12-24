import {
  type MoorageInstructionsGetInput,
  type MoorageInstructionsSaveInput,
  type MoorageInstructionsVersionInput,
} from "@t3tools/contracts/moorageInstructions";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { keepsProducts } from "./home.ts";
import * as InstructionStore from "./InstructionStore.ts";

/** A call over the app's connection is the server's own person. */
const PERSON: MoorageWorkActor = { type: "person", name: null };

/** The handlers of `moorage.instructions.*`. They answer also where the storage is not open. */
export const makeInstructionRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const missing = new MoorageProductsUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  const withStore = <A, E, R>(
    use: (service: InstructionStore.InstructionStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageProductsUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });

  return {
    [WS_METHODS.moorageInstructionsSubscribe]: () =>
      Stream.unwrap(withStore((service) => Effect.succeed(service.changes))),
    [WS_METHODS.moorageInstructionsGet]: (input: MoorageInstructionsGetInput) =>
      withStore((service) => service.get(input.owner)),
    [WS_METHODS.moorageInstructionsVersion]: (input: MoorageInstructionsVersionInput) =>
      withStore((service) => service.version(input)),
    [WS_METHODS.moorageInstructionsSave]: (input: MoorageInstructionsSaveInput) =>
      withStore((service) => service.save(input, PERSON)),
  };
});
