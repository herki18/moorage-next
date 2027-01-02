import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { keepsProducts } from "../products/home.ts";
import * as BackupHttp from "./backupHttp.ts";
import * as Backups from "./Backups.ts";
import * as BackupSets from "./BackupSets.ts";
import * as ReceivedBackups from "./ReceivedBackups.ts";

/** The daily backup, on the main server alone. */
export const layer = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps ? Backups.layer.pipe(Layer.provide(BackupSets.layer)) : Layer.empty,
  ),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(Effect.logError("Backups are off until the next start", { cause })),
  ),
);

/** Every server takes those of a linked one, also one that is a main server itself. */
export const layerHttp = BackupHttp.layer.pipe(
  Layer.provide(ReceivedBackups.layer.pipe(Layer.provide(BackupSets.layer))),
);
