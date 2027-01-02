import { type MoorageBackupAnswer, MoorageBackupManifest } from "@t3tools/contracts/moorageBackups";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as BackupSets from "./BackupSets.ts";
import { isDiskFull, MANIFEST } from "./BackupSets.ts";
import { renameWhenFree } from "./renameWhenFree.ts";

export class BackupNotKeptError extends Schema.TaggedError<BackupNotKeptError>()(
  "BackupNotKeptError",
  {
    /** `not-asked`: a piece of a backup that was not offered. `damaged`: it did not arrive as sent. */
    reason: Schema.Literals(["not-asked", "damaged", "disk-full", "failed"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * The backups a linked main server leaves here. They outlast its link, as they are for the day that
 * server is gone. One counts only once all of it is here and is what was sent.
 */
export class ReceivedBackups extends Context.Service<
  ReceivedBackups,
  {
    readonly offer: (
      manifest: MoorageBackupManifest,
    ) => Effect.Effect<MoorageBackupAnswer, BackupNotKeptError>;
    /** Adds `bytes` to a file of an offered backup, when it has come exactly as far as `from`. */
    readonly add: (piece: {
      readonly mainServer: string;
      readonly id: string;
      readonly database: string;
      readonly from: number;
      readonly bytes: Uint8Array;
    }) => Effect.Effect<MoorageBackupAnswer, BackupNotKeptError>;
  }
>()("t3/moorage/backups/ReceivedBackups") {}

const ManifestJson = Schema.fromJsonString(MoorageBackupManifest);
const encodeManifest = Schema.encodeEffect(ManifestJson);
const decodeManifest = Schema.decodeEffect(ManifestJson);
const isNotKept = Schema.is(BackupNotKeptError);
const ARRIVING = ".arriving-";

const notKept = (cause: unknown) =>
  isNotKept(cause)
    ? cause
    : new BackupNotKeptError({ reason: isDiskFull(cause) ? "disk-full" : "failed", cause });

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sets = yield* BackupSets.BackupSets;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const writing = yield* Semaphore.make(1);
  const folderOf = (mainServer: string) =>
    path.join(stateDir, "moorage", "backups-received", mainServer);

  /** The first byte that is not here yet, or the backup in its place once all are. */
  const proceed = Effect.fnUntraced(function* (arriving: string, manifest: MoorageBackupManifest) {
    for (const { database, bytes } of manifest.files) {
      const file = path.join(arriving, `${database}.gz`);
      const has = (yield* fs.exists(file)) ? Number((yield* fs.stat(file)).size) : 0;
      if (has < bytes) return { status: "send" as const, database, from: has };
    }
    yield* sets.verify(arriving).pipe(
      Effect.tapError(() => fs.remove(arriving, { recursive: true })),
      Effect.mapError((cause) => new BackupNotKeptError({ reason: "damaged", cause })),
    );
    const into = folderOf(manifest.mainServer);
    const folder = path.join(into, manifest.id);
    yield* fs.remove(folder, { recursive: true, force: true });
    yield* renameWhenFree(arriving, folder).pipe(Effect.provideService(FileSystem.FileSystem, fs));
    yield* sets.prune(into);
    return { status: "kept" as const, folder };
  });

  const offer = Effect.fn("ReceivedBackups.offer")(
    function* (manifest: MoorageBackupManifest) {
      const into = folderOf(manifest.mainServer);
      const kept = (yield* sets.list(into)).find((set) => set.manifest.id === manifest.id);
      if (kept !== undefined && Equal.equals(kept.manifest, manifest))
        return { status: "kept" as const, folder: kept.folder };
      const arriving = path.join(into, `${ARRIVING}${manifest.id}`);
      const before = yield* fs
        .readFileString(path.join(arriving, MANIFEST))
        .pipe(Effect.flatMap(decodeManifest), Effect.option);
      if (Option.isNone(before) || !Equal.equals(before.value, manifest)) {
        // Only the newest matters, so what another one left unfinished goes.
        for (const name of (yield* fs.exists(into)) ? yield* fs.readDirectory(into) : [])
          if (name.startsWith(ARRIVING))
            yield* fs.remove(path.join(into, name), { recursive: true });
        yield* fs.makeDirectory(arriving, { recursive: true, mode: 0o700 });
        yield* writeFileStringAtomically({
          filePath: path.join(arriving, MANIFEST),
          contents: yield* encodeManifest(manifest),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      }
      return yield* proceed(arriving, manifest);
    },
    Effect.mapError(notKept),
    writing.withPermit,
  );

  const add: ReceivedBackups["Service"]["add"] = Effect.fn("ReceivedBackups.add")(
    function* ({ mainServer, id, database, from, bytes }) {
      const arriving = path.join(folderOf(mainServer), `${ARRIVING}${id}`);
      const manifest = yield* fs.readFileString(path.join(arriving, MANIFEST)).pipe(
        Effect.flatMap(decodeManifest),
        Effect.mapError((cause) => new BackupNotKeptError({ reason: "not-asked", cause })),
      );
      const next = yield* proceed(arriving, manifest);
      // A piece that came twice, or after another sender's, is answered with where it stands.
      if (next.status === "kept" || next.database !== database || next.from !== from) return next;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(path.join(arriving, `${database}.gz`), {
            flag: "a",
            mode: 0o600,
          });
          yield* file.writeAll(bytes);
          yield* file.sync;
        }),
      );
      return yield* proceed(arriving, manifest);
    },
    Effect.mapError(notKept),
    writing.withPermit,
  );

  return ReceivedBackups.of({ offer, add });
});

export const layer = Layer.effect(ReceivedBackups, make);
