import { createMoorageBackupsAtom } from "@t3tools/client-runtime/state/moorage-backups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageBackupStatus } from "@t3tools/contracts/moorageBackups";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { serverEnvironment } from "../state/server.ts";

/** How the backups of a main server stand; null for any other server, and until it has answered. */
export const backupsAtom = createMoorageBackupsAtom(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);
const NONE = Atom.make<MoorageBackupStatus | null>(null);

export const backupsAtomOf = (mainServer: EnvironmentId | null) =>
  mainServer === null ? NONE : backupsAtom(mainServer);
