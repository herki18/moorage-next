import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** Each computer answers for its own fresh folders. */
export function createMoorageFreshFoldersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Read when a page shows it; refresh it after a folder is deleted. */
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-fresh-folders:list",
      tag: WS_METHODS.moorageFreshFoldersList,
    }),
    inspect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-fresh-folders:inspect",
      tag: WS_METHODS.moorageFreshFoldersInspect,
    }),
    startAnyway: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:moorage-fresh-folders:start-anyway",
      tag: WS_METHODS.moorageFreshFoldersStartAnyway,
    }),
  };
}
