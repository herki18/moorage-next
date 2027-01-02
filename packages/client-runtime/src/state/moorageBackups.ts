import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageBackupStatus } from "@t3tools/contracts/moorageBackups";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * How the backups of a main server stand, as it last said. Null for any other server, one too old to
 * make them, and until it has answered.
 */
export function createMoorageBackupsAtom<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:moorage-backups:status",
    tag: WS_METHODS.moorageBackupsStatus,
    refreshIntervalMs: 60_000,
  });
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): MoorageBackupStatus | null => {
      const capabilities = get(configValueAtom(environmentId))?.environment.capabilities;
      return capabilities?.moorageProducts === true && capabilities.moorageBackups === true
        ? Option.getOrNull(AsyncResult.value(get(status({ environmentId, input: {} }))))
        : null;
    }),
  );
}
