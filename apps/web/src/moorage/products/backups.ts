import { useAtomValue } from "@effect/atom-react";
import { createMoorageBackupsAtom } from "@t3tools/client-runtime/state/moorage-backups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageBackupStatus } from "@t3tools/contracts/moorageBackups";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { serverEnvironment } from "~/state/server";

const backupsAtom = createMoorageBackupsAtom(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);
const NONE = Atom.make<MoorageBackupStatus | null>(null);

/** How the backups of the main server stand; null without one, and until it has answered. */
export const useBackups = (mainServer: EnvironmentId | null) =>
  useAtomValue(mainServer === null ? NONE : backupsAtom(mainServer));
