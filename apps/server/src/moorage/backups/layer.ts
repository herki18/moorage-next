import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BackupHttp from "./backupHttp.ts";
import * as Backups from "./Backups.ts";
import * as BackupSets from "./BackupSets.ts";
import * as ReceivedBackups from "./ReceivedBackups.ts";

/** The daily backup. It waits on a server that is not the main one, which can change. */
export const layer = Backups.layer.pipe(
  Layer.provide(BackupSets.layer),
  Layer.catchCause((cause) =>
    Layer.effectDiscard(Effect.logError("Backups are off until the next start", { cause })),
  ),
);

/** Every server takes those of a linked one, also one that is a main server itself. */
export const layerHttp = BackupHttp.layer.pipe(
  Layer.provide(ReceivedBackups.layer.pipe(Layer.provide(BackupSets.layer))),
);
