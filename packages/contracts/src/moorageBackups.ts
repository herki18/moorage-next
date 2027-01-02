import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt } from "./baseSchemas.ts";
import { MoorageProductsUnavailableError } from "./moorageProducts.ts";

export const MOORAGE_BACKUPS_WS_METHODS = {
  moorageBackupsStatus: "moorage.backups.status",
} as const;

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

/**
 * A link's session posts a manifest here. The answer asks for the bytes of one file from an offset,
 * which go to this path with `/<main server>/<backup>/<database>/<offset>`, and each of those gets
 * such an answer too. So a send that was cut off goes on where it stopped.
 */
export const MOORAGE_BACKUPS_ROUTE = "/api/links/backups";
export const MOORAGE_BACKUP_PIECE_BYTES = 4 * 1024 * 1024;

export const MoorageBackupAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("send"),
    database: Schema.Literals(MOORAGE_BACKUP_DATABASES),
    from: NonNegativeInt,
  }),
  /** All of it is there, looked through and kept in `folder`. */
  Schema.Struct({ status: Schema.Literal("kept"), folder: Schema.String }),
]);
export type MoorageBackupAnswer = typeof MoorageBackupAnswer.Type;

/**
 * How old the newest backup on a computer that is off may get, in milliseconds. Then apps warn, and
 * another computer may take its place. A weekend is shorter.
 */
export const MOORAGE_BACKUP_AWAY_MS = 3 * 24 * 60 * 60 * 1000;

/** Why a linked computer does not have the newest backup. */
export const MoorageBackupSendProblem = Schema.Literals([
  "unreachable",
  /** It runs a version that takes no backups, or not Moorage Next. */
  "older",
  "no-full-access",
  /** Linked environments are switched off there. */
  "off",
  "link-ended",
  "disk-full",
  /** It answered, but did not take it; this server's log says more. */
  "failed",
]);
export type MoorageBackupSendProblem = typeof MoorageBackupSendProblem.Type;

export const MoorageBackupStatus = Schema.Struct({
  /** Null until the first one is made, some minutes after the server starts. */
  newest: Schema.NullOr(Schema.Struct({ takenAt: NonNegativeInt, folder: Schema.String })),
  /** How many are kept on this server. */
  kept: NonNegativeInt,
  /** Why the last try made none; null when it went well, or before the first. */
  problem: Schema.NullOr(Schema.Literals(["damaged", "disk-full", "failed"])),
  /** The linked computer that gets them, or would; null while none is linked with full access. */
  elsewhere: Schema.NullOr(
    Schema.Struct({
      label: Schema.String,
      /** The newest one it has, by when it was made; null while it has none. */
      newest: Schema.NullOr(Schema.Struct({ takenAt: NonNegativeInt, folder: Schema.String })),
      problem: Schema.NullOr(MoorageBackupSendProblem),
    }),
  ),
});
export type MoorageBackupStatus = typeof MoorageBackupStatus.Type;

export const MoorageBackupsRpcs = [
  /** Only the main server makes backups; the others fail. */
  Rpc.make(MOORAGE_BACKUPS_WS_METHODS.moorageBackupsStatus, {
    payload: Schema.Struct({}),
    success: MoorageBackupStatus,
    error: Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]),
  }),
] as const;
