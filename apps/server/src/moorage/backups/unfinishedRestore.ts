import * as NodeSqlite from "node:sqlite";

import { MOORAGE_BACKUP_DATABASES } from "@t3tools/contracts/moorageBackups";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import { renameWhenFree } from "./renameWhenFree.ts";

/** There once a restore is decided: from then on it is finished, whatever stops. */
const READY = "ready.json";
const SIDE_FILES = ["", "-wal", "-shm"] as const;

const Ready = Schema.fromJsonString(
  Schema.Struct({
    /** The `user_version` of each restored database, so one that is in place is known. */
    token: Schema.Int,
    /** Where the files that are replaced go; null when nobody misses them. */
    replaced: Schema.NullOr(Schema.String),
  }),
);
const encodeReady = Schema.encodeEffect(Ready);
const decodeReady = Schema.decodeEffect(Ready);

/** Holds the databases of a restore until they are in place. */
export const restoringFolder = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return path.join(stateDir, "moorage", "backups", "restoring");
});

/** After this, `finishRestore` puts in place what is not, also after a crash. */
export const decideRestore = Effect.fn("moorage.decideRestore")(function* (
  ready: typeof Ready.Type,
) {
  const path = yield* Path.Path;
  yield* writeFileStringAtomically({
    filePath: path.join(yield* restoringFolder, READY),
    contents: yield* encodeReady(ready),
  });
});

export const isRestoreDecided = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.exists(path.join(yield* restoringFolder, READY));
});

const tokenOf = (file: string) =>
  Effect.sync(() => {
    try {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        return database.prepare("PRAGMA user_version").get()?.user_version;
      } finally {
        database.close();
      }
    } catch {
      return undefined;
    }
  });

/** The databases open at the same time, and each waits here until all are in place. */
const finishing = Semaphore.makeUnsafe(1);

/**
 * Puts the databases of a decided restore in place. Nobody may have the lists open, so each of their
 * databases runs it before it opens. Stopped halfway, it goes on from there the next time. Without
 * a decided restore it only looks for one file.
 */
export const finishRestore = Effect.gen(function* () {
  if (!(yield* isRestoreDecided)) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = yield* restoringFolder;
  const { token, replaced } = yield* fs
    .readFileString(path.join(folder, READY))
    .pipe(Effect.flatMap(decodeReady));
  for (const name of MOORAGE_BACKUP_DATABASES) {
    const fresh = path.join(folder, name);
    const file = path.join(stateDir, name);
    // One that is gone from here is in place, and one that was written in place has the token.
    if (!(yield* fs.exists(fresh)) || (yield* tokenOf(file)) === token) continue;
    for (const side of SIDE_FILES) {
      if (!(yield* fs.exists(`${file}${side}`))) continue;
      yield* replaced === null
        ? fs.remove(`${file}${side}`)
        : renameWhenFree(`${file}${side}`, path.join(replaced, `${name}${side}`));
    }
    yield* renameWhenFree(fresh, file);
  }
  yield* fs.remove(folder, { recursive: true });
}).pipe(finishing.withPermit, Effect.withSpan("moorage.finishRestore"));
