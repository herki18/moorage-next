import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/**
 * The instructions of Products and Projects. Use all but `ofThread` only for the one server
 * `chooseProductsHome` picks. No answer is kept on the device: people may write there what should
 * not lie on every phone and browser.
 */
export function createMoorageInstructionsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-instructions:changes",
    tag: WS_METHODS.moorageInstructionsSubscribe,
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
    get: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-instructions:get",
      tag: WS_METHODS.moorageInstructionsGet,
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    version: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-instructions:version",
      tag: WS_METHODS.moorageInstructionsVersion,
      isFinal: () => true,
    }),
    waiting: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-instructions:waiting",
      tag: WS_METHODS.moorageInstructionsWaiting,
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    ofThread: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-instructions:of-thread",
      tag: WS_METHODS.moorageInstructionsOfThread,
      // A confirmed copy is no change, but its age is shown.
      refreshIntervalMs: 30_000,
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-instructions:save",
      tag: WS_METHODS.moorageInstructionsSave,
    }),
    decide: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-instructions:decide",
      tag: WS_METHODS.moorageInstructionsDecide,
    }),
  };
}
