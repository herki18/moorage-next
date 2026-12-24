import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** What the server that keeps Products sent to the computers it links to. Ask only that server. */
export function createMoorageCopiesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    sent: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:moorage-copies:sent",
      tag: WS_METHODS.moorageCopiesSent,
      refreshIntervalMs: 30_000,
    }),
  };
}
