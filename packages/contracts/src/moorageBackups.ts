import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

/**
 * What a backup holds: every database of the main server's lists, saved together. Artifacts and
 * chat history are in none of them.
 */
export const MOORAGE_BACKUP_DATABASES = [
  "moorage-work.sqlite",
  "moorage-skills.sqlite",
  "moorage-products.sqlite",
] as const;

/** Names its folder, so it must be safe in a path everywhere. They sort by time. */
export const MoorageBackupId = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f]{8}$/),
);

/** The list of a backup's files, written last: a folder without it is no backup. */
export const MoorageBackupManifest = Schema.Struct({
  /** Goes up when a backup holds something an older version would leave out without a word. */
  format: Schema.Literal(1),
  id: MoorageBackupId,
  /** Epoch milliseconds. */
  takenAt: NonNegativeInt,
  /** The permanent id of the job of main server. It names a folder too. */
  mainServer: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  /** What the computer it was made on is called. */
  from: Schema.String.check(Schema.isMaxLength(256)),
  files: Schema.Array(
    Schema.Struct({
      database: Schema.Literals(MOORAGE_BACKUP_DATABASES),
      /** Of the file as it lies there, the database's name with `.gz`. */
      bytes: NonNegativeInt,
      sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    }),
  ).check(
    Schema.makeFilter(
      (files) =>
        files.length === MOORAGE_BACKUP_DATABASES.length &&
        MOORAGE_BACKUP_DATABASES.every((name) => files.some(({ database }) => database === name)),
    ),
  ),
});
export type MoorageBackupManifest = typeof MoorageBackupManifest.Type;
