import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MoorageProductsList } from "@t3tools/contracts/moorageProducts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { persistQuery } from "./queryPersistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * The Products an environment keeps. Use them only for the one server `chooseProductsHome` picks:
 * other servers keep none, or keep a list nobody else sees.
 */
export function createMoorageProductsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-products:changes",
    tag: WS_METHODS.moorageProductsSubscribe,
  });
  const changedRevision = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.match(AsyncResult.value(get(changes({ environmentId, input: {} }))), {
        onNone: () => null,
        onSome: (change) => change.revision,
      }),
    ),
  );

  return {
    /** Read again after every change; the last answer is kept for when the server is away. */
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-products:list",
      tag: WS_METHODS.moorageProductsList,
      persistence: persistQuery(MoorageProductsList),
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    addProduct: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:add-product",
      tag: WS_METHODS.moorageProductsAddProduct,
    }),
    changeProduct: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:change-product",
      tag: WS_METHODS.moorageProductsChangeProduct,
    }),
    removeProduct: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:remove-product",
      tag: WS_METHODS.moorageProductsRemoveProduct,
    }),
    addProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:add-project",
      tag: WS_METHODS.moorageProductsAddProject,
    }),
    changeProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:change-project",
      tag: WS_METHODS.moorageProductsChangeProject,
    }),
    removeProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:remove-project",
      tag: WS_METHODS.moorageProductsRemoveProject,
    }),
    claimDefaultCheckout: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:claim-default-checkout",
      tag: WS_METHODS.moorageProductsClaimDefaultCheckout,
    }),
    chooseDefaultCheckout: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:choose-default-checkout",
      tag: WS_METHODS.moorageProductsChooseDefaultCheckout,
    }),
    forgetCheckout: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:forget-checkout",
      tag: WS_METHODS.moorageProductsForgetCheckout,
    }),
    bringBackCheckout: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-products:bring-back-checkout",
      tag: WS_METHODS.moorageProductsBringBackCheckout,
    }),
  };
}
