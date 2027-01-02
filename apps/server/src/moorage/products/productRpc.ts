import {
  type MoorageAddProductInput,
  type MoorageAddProjectInput,
  type MoorageChangeProductInput,
  type MoorageChangeProjectInput,
  type MoorageCheckoutInput,
  type MoorageChooseDefaultCheckoutInput,
  type MoorageClaimDefaultCheckoutInput,
  MoorageProductsUnavailableError,
  type MoorageRemoveInput,
} from "@t3tools/contracts/moorageProducts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { keepsProducts } from "./home.ts";
import * as ProductStore from "./ProductStore.ts";
import { remoteMainBranch } from "./remoteMainBranch.ts";

/** The handlers of `moorage.products.*`. They answer also where the storage is not open. */
export const makeProductRpcHandlers = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(ProductStore.ProductStore);
  const gitContext = yield* Effect.context<Effect.Services<ReturnType<typeof remoteMainBranch>>>();
  const missing = new MoorageProductsUnavailableError({
    operation: (yield* keepsProducts) ? "open" : "elsewhere",
  });
  const withStore = <A, E, R>(
    use: (service: ProductStore.ProductStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageProductsUnavailableError, R> => Effect.fail(missing),
      onSome: use,
    });

  return {
    [WS_METHODS.moorageProductsList]: () => withStore((service) => service.list),
    [WS_METHODS.moorageProductsSubscribe]: () =>
      Stream.unwrap(withStore((service) => Effect.succeed(service.changes))),
    [WS_METHODS.moorageProductsAddProduct]: (input: MoorageAddProductInput) =>
      withStore((service) => service.addProduct(input)),
    [WS_METHODS.moorageProductsChangeProduct]: (input: MoorageChangeProductInput) =>
      withStore((service) => service.changeProduct(input)),
    [WS_METHODS.moorageProductsRemoveProduct]: (input: MoorageRemoveInput) =>
      withStore((service) => service.removeProduct(input)),
    [WS_METHODS.moorageProductsAddProject]: (input: MoorageAddProjectInput) =>
      withStore((service) =>
        (input.branch === undefined
          ? remoteMainBranch(input.repository).pipe(Effect.provide(gitContext))
          : Effect.succeed(null)
        ).pipe(
          Effect.flatMap((branch) =>
            service.addProject(branch === null ? input : { ...input, branch }),
          ),
        ),
      ),
    [WS_METHODS.moorageProductsChangeProject]: (input: MoorageChangeProjectInput) =>
      withStore((service) => service.changeProject(input)),
    [WS_METHODS.moorageProductsRemoveProject]: (input: MoorageRemoveInput) =>
      withStore((service) => service.removeProject(input)),
    [WS_METHODS.moorageProductsClaimDefaultCheckout]: (input: MoorageClaimDefaultCheckoutInput) =>
      withStore((service) => service.claimDefaultCheckout(input)),
    [WS_METHODS.moorageProductsChooseDefaultCheckout]: (input: MoorageChooseDefaultCheckoutInput) =>
      withStore((service) => service.chooseDefaultCheckout(input)),
    [WS_METHODS.moorageProductsForgetCheckout]: (input: MoorageCheckoutInput) =>
      withStore((service) => service.forgetCheckout(input)),
    [WS_METHODS.moorageProductsBringBackCheckout]: (input: MoorageCheckoutInput) =>
      withStore((service) => service.bringBackCheckout(input)),
  };
});
