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
 * The MCP servers of Products and Projects. Use `get` and the changes only for the one server
 * `chooseProductsHome` picks; `here`, `setKey` and `putBack` are about the computer that is asked.
 */
export function createMoorageMcpServersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:moorage-mcp:changes",
    tag: WS_METHODS.moorageMcpSubscribe,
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
      label: "environment-data:moorage-mcp:get",
      tag: WS_METHODS.moorageMcpGet,
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    here: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-mcp:here",
      tag: WS_METHODS.moorageMcpHere,
      refreshTrigger: ({ environmentId }) => changedRevision(environmentId),
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-mcp:save",
      tag: WS_METHODS.moorageMcpSave,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-mcp:remove",
      tag: WS_METHODS.moorageMcpRemove,
    }),
    switch: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-mcp:switch",
      tag: WS_METHODS.moorageMcpSwitch,
    }),
    setKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-mcp:set-key",
      tag: WS_METHODS.moorageMcpSetKey,
    }),
    putBack: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-mcp:put-back",
      tag: WS_METHODS.moorageMcpPutBack,
    }),
  };
}
