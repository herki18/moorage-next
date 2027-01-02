// oxlint-disable effecttsgo/node-builtin-import -- SQLite's online backup, and files hashed and packed as they stream.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

import { MOORAGE_BACKUP_DATABASES, MoorageBackupManifest } from "@t3tools/contracts/moorageBackups";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as SkillsDatabase from "../skills/SkillsDatabase.ts";
import * as WorkDatabase from "../work/WorkDatabase.ts";
import { tellListsReplaced } from "./listsReplaced.ts";
import { renameWhenFree } from "./renameWhenFree.ts";
import { replaceOpenLists } from "./replaceOpenLists.ts";
import {
  decideRestore,
  finishRestore,
  isRestoreDecided,
  restoringFolder,
} from "./unfinishedRestore.ts";

type DatabaseName = (typeof MOORAGE_BACKUP_DATABASES)[number];

const PARTS = {
  "moorage-work.sqlite": {
    ...WorkDatabase.WORK_STEPS,
    migrate: WorkDatabase.migrate,
    state: "work_state",
  },
  "moorage-skills.sqlite": {
    ...SkillsDatabase.SKILLS_STEPS,
    migrate: SkillsDatabase.migrate,
    state: "skill_state",
  },
  "moorage-products.sqlite": {
    ...ProductsDatabase.PRODUCTS_STEPS,
    migrate: ProductsDatabase.migrate,
    state: "products_state",
  },
} satisfies Record<DatabaseName, unknown>;
/** What a new server writes there by itself. A row in any other table is somebody's. */
const OWN_ROWS = ["work_state", "work_kinds", "work_kind_states", "skill_state", "products_state"];

export const MANIFEST = "manifest.json";
/** One a day, so about as many days. By number, so that none goes while new ones fail. */
const KEPT = 14;
const UNFINISHED = ".unfinished-";
const LEFT_BEHIND_MS = Duration.toMillis(Duration.days(1));
/** About 4 MB at a time: each piece is one visit to a thread of the pool. */
const PAGES_AT_ONCE = 1024;

/** The lists could not be saved. What was saved before is untouched. */
export class BackupNotSavedError extends Schema.TaggedError<BackupNotSavedError>()(
  "BackupNotSavedError",
  {
    reason: Schema.Literals(["missing", "damaged", "disk-full", "failed"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing":
        return "This server has no Work Items, skills and Products to save.";
      case "damaged":
        return "A database of this server is damaged, so no backup was made of it.";
      case "disk-full":
        return "The disk is full, so no backup could be made.";
      case "failed":
        return "The backup could not be made.";
    }
  }
}

/** A folder that must not be restored. */
export class BackupUnusableError extends Schema.TaggedError<BackupUnusableError>()(
  "BackupUnusableError",
  {
    reason: Schema.Literals(["incomplete", "damaged", "newer"]),
    folder: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "incomplete":
        return `${this.folder} is not a complete backup: a file is missing. Nothing was changed.`;
      case "damaged":
        return `The backup in ${this.folder} is damaged. Use another one. Nothing was changed.`;
      case "newer":
        return `The backup in ${this.folder} was made by a version of Moorage Next that this one does not know. Update Moorage Next here first. Nothing was changed.`;
    }
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** A good backup that was not put back. */
export class BackupNotRestoredError extends Schema.TaggedError<BackupNotRestoredError>()(
  "BackupNotRestoredError",
  {
    reason: Schema.Literals(["has-data", "in-use", "unfinished", "failed"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "has-data":
        return "This server already has Work Items, skills or Products of its own, or they can't be read. Nothing was changed. Only a person may choose to replace them.";
      case "in-use":
        return "Something else is using these lists. Try again, or stop the server first. Nothing was changed.";
      case "unfinished":
        return "The backup is not in place everywhere yet. Restart this server to finish it.";
      case "failed":
        return "The backup could not be put back. Nothing was changed.";
    }
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export interface BackupSet {
  readonly folder: string;
  readonly manifest: MoorageBackupManifest;
}

/**
 * The lists of the main server as a folder that can be kept, sent and put back: Work Items, skills,
 * and Products with their instructions. It knows no schedule and no other computer.
 */
export class BackupSets extends Context.Service<
  BackupSets,
  {
    /**
     * Saves all of it as it is at one moment, into a folder of its own in `into`. The server goes
     * on reading and writing meanwhile. `from` is what this computer is called.
     */
    readonly save: (input: {
      readonly into: string;
      readonly from: string;
    }) => Effect.Effect<BackupSet, BackupNotSavedError>;
    /** The finished ones in a folder, newest first. Reads only their manifests. */
    readonly list: (into: string) => Effect.Effect<ReadonlyArray<BackupSet>>;
    /** Drops the oldest finished ones in a folder, beyond the two weeks that are kept. */
    readonly prune: (into: string) => Effect.Effect<void>;
    /** Every file is there, byte for byte. It may still be from a newer version. */
    readonly verify: (folder: string) => Effect.Effect<MoorageBackupManifest, BackupUnusableError>;
    /** `verify`, and every database is sound and one this version can open. */
    readonly check: (folder: string) => Effect.Effect<MoorageBackupManifest, BackupUnusableError>;
    /**
     * Checks a backup and makes it this server's lists, all of it or nothing, also when it is
     * stopped halfway. A running server goes on with them at once. Without `replace`, which takes a
     * person's explicit choice, only a server that has none of its own gets them. What was there
     * stays in the folder `replaced`.
     */
    readonly restore: (
      folder: string,
      options: { readonly replace: boolean },
    ) => Effect.Effect<
      { readonly manifest: MoorageBackupManifest; readonly replaced: string | null },
      BackupUnusableError | BackupNotRestoredError
    >;
  }
>()("t3/moorage/backups/BackupSets") {}

/** One step of the work, with what Node said. It becomes one of the errors above. */
class StepError extends Schema.TaggedError<StepError>()("StepError", { cause: Schema.Defect() }) {}
const stepError = (cause: unknown) => new StepError({ cause });
const isNotSaved = Schema.is(BackupNotSavedError);
const isUnusable = Schema.is(BackupUnusableError);
const isNotRestored = Schema.is(BackupNotRestoredError);

const ManifestJson = Schema.fromJsonString(MoorageBackupManifest);
const encodeManifest = Schema.encodeEffect(ManifestJson);
const decodeManifest = Schema.decodeEffect(ManifestJson);
const decodeFormat = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ format: Schema.Number })),
);

/** In UTC, without what Windows allows in no name. */
const fileTime = (at: number) =>
  `${DateTime.formatIso(DateTime.makeUnsafe(at)).slice(0, 19).replaceAll(":", "-")}Z`;

const hasCode = (error: unknown, codes: ReadonlyArray<unknown>): boolean => {
  let cause = error;
  for (let depth = 0; Predicate.isObject(cause) && depth < 10; depth++) {
    if (codes.includes(cause.errcode) || codes.includes(cause.code)) return true;
    cause = cause.cause ?? cause.reason;
  }
  return false;
};
/** SQLITE_FULL is 13. */
export const isDiskFull = (cause: unknown) => hasCode(cause, ["ENOSPC", "EDQUOT", 13]);

/** SQLITE_CORRUPT and SQLITE_NOTADB are 11 and 26. */
const notSaved = (cause: unknown) =>
  isNotSaved(cause)
    ? cause
    : new BackupNotSavedError({
        reason: isDiskFull(cause) ? "disk-full" : hasCode(cause, [11, 26]) ? "damaged" : "failed",
        cause,
      });

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();
  const provideFiles = Effect.provideService(FileSystem.FileSystem, fs);
  const packed = (folder: string, name: string) => path.join(folder, `${name}.gz`);

  /** A private folder for what is not finished. What is still in it when the scope closes goes. */
  const workFolder = Effect.fnUntraced(function* (parent: string) {
    yield* fs.makeDirectory(parent, { recursive: true, mode: 0o700 });
    const now = yield* Clock.currentTimeMillis;
    for (const name of yield* fs.readDirectory(parent)) {
      if (!name.startsWith(UNFINISHED)) continue;
      // Left by a server that was killed meanwhile. A younger one may be in use.
      const left = path.join(parent, name);
      const { mtime } = yield* fs.stat(left);
      if (
        now - Option.match(mtime, { onNone: () => 0, onSome: (at) => at.getTime() }) >
        LEFT_BEHIND_MS
      )
        yield* fs.remove(left, { recursive: true, force: true });
    }
    return yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory: parent, prefix: UNFINISHED }),
      (folder) =>
        fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore({ log: true })),
    );
  });

  const stream = (run: (signal: AbortSignal) => Promise<unknown>) =>
    Effect.tryPromise({ try: run, catch: stepError });

  const digestOf = (file: string) => {
    const hash = NodeCrypto.createHash("sha256");
    return stream((signal) =>
      NodeStreamPromises.pipeline(NodeFS.createReadStream(file), hash, { signal }),
    ).pipe(Effect.map(() => hash.digest("hex")));
  };

  /** Looks a copy through, off the event loop, and leaves it one file that stands by itself. */
  const inspect = Effect.fn("BackupSets.inspect")(
    function* (_file: string, name: DatabaseName) {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = DELETE`;
      const sound = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
      if (sound[0]?.integrity_check !== "ok") return yield* stepError({ errcode: 11, sound });
      const { table, names } = PARTS[name];
      const steps = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM ${sql(table)}
      `;
      const [job] =
        name === "moorage-products.sqlite"
          ? yield* sql<{ readonly main_server_id: string }>`
              SELECT main_server_id FROM products_state
            `.pipe(Effect.orElseSucceed(() => []))
          : [];
      return {
        // By name too: two branches can give different steps one number.
        known: steps.every((step) => names.includes(`${step.migration_id}_${step.name}`)),
        mainServer: job?.main_server_id,
      };
    },
    (effect, file) =>
      effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: file, writerWorker: true }))),
  );

  const save = Effect.fn("BackupSets.save")(
    function* ({ into, from }: { readonly into: string; readonly from: string }) {
      const working = yield* workFolder(into);
      const sources = yield* Effect.acquireRelease(
        Effect.sync((): Array<readonly [DatabaseName, NodeSqlite.DatabaseSync]> => []),
        (opened) => Effect.sync(() => opened.forEach(([, database]) => database.close())),
      );
      for (const name of MOORAGE_BACKUP_DATABASES)
        if (!(yield* fs.exists(path.join(stateDir, name))))
          return yield* new BackupNotSavedError({ reason: "missing", cause: { name } });
      const at = yield* Clock.currentTimeMillis;
      // Each gets its read transaction before any is copied, so all show the same moment. Products
      // come last: what Work Items and skills name there is made before them and keeps its name.
      yield* Effect.try({
        try: () => {
          for (const name of MOORAGE_BACKUP_DATABASES) {
            const database = new NodeSqlite.DatabaseSync(path.join(stateDir, name), {
              readOnly: true,
            });
            sources.push([name, database]);
            database.exec("BEGIN");
            database.prepare("SELECT count(*) FROM sqlite_schema").get();
          }
        },
        catch: stepError,
      });
      const files: Array<MoorageBackupManifest["files"][number]> = [];
      let mainServer: string | undefined;
      for (const [name, database] of sources) {
        const copy = path.join(working, name);
        yield* fs.writeFileString(copy, "", { mode: 0o600 });
        // It can't be stopped halfway, and closing the database under it would be a crash.
        yield* Effect.uninterruptible(
          stream(() => NodeSqlite.backup(database, copy, { rate: PAGES_AT_ONCE })),
        );
        const looked = yield* inspect(copy, name);
        mainServer ??= looked.mainServer;
        const file = packed(working, name);
        yield* stream((signal) =>
          NodeStreamPromises.pipeline(
            NodeFS.createReadStream(copy),
            NodeZlib.createGzip(),
            NodeFS.createWriteStream(file, { mode: 0o600, flush: true }),
            { signal },
          ),
        );
        yield* fs.remove(copy);
        files.push({
          database: name,
          bytes: Number((yield* fs.stat(file)).size),
          sha256: yield* digestOf(file),
        });
      }
      const manifest: MoorageBackupManifest = {
        format: 1,
        id: `${fileTime(at)}-${NodeCrypto.randomBytes(4).toString("hex")}`,
        takenAt: at,
        mainServer: mainServer ?? "",
        from: from.slice(0, 256),
        files,
      };
      yield* finish(working, manifest);
      const folder = path.join(into, manifest.id);
      yield* renameWhenFree(working, folder).pipe(provideFiles);
      return { folder, manifest };
    },
    Effect.scoped,
    Effect.mapError(notSaved),
  );

  const finish = Effect.fnUntraced(function* (folder: string, manifest: MoorageBackupManifest) {
    const contents = yield* encodeManifest(manifest);
    yield* writeFileStringAtomically({ filePath: path.join(folder, MANIFEST), contents }).pipe(
      provideFiles,
      Effect.provideService(Path.Path, path),
    );
  });

  const readManifest = (folder: string) =>
    fs.readFileString(path.join(folder, MANIFEST)).pipe(
      Effect.mapError((cause) => new BackupUnusableError({ reason: "incomplete", folder, cause })),
      Effect.flatMap((text) =>
        decodeManifest(text).pipe(
          Effect.catch((cause) =>
            Effect.flatMap(Effect.option(decodeFormat(text)), (read) =>
              Effect.fail(
                new BackupUnusableError({
                  reason: Option.isSome(read) && read.value.format > 1 ? "newer" : "damaged",
                  folder,
                  cause,
                }),
              ),
            ),
          ),
        ),
      ),
    );

  const verify = Effect.fn("BackupSets.verify")(function* (folder: string) {
    const manifest = yield* readManifest(folder);
    for (const { database, bytes, sha256 } of manifest.files) {
      const file = packed(folder, database);
      const found = yield* fs
        .stat(file)
        .pipe(
          Effect.mapError(
            (cause) => new BackupUnusableError({ reason: "incomplete", folder, cause }),
          ),
        );
      const digest = yield* digestOf(file).pipe(
        Effect.mapError((cause) => new BackupUnusableError({ reason: "damaged", folder, cause })),
      );
      if (Number(found.size) !== bytes || digest !== sha256)
        return yield* new BackupUnusableError({ reason: "damaged", folder, cause: { database } });
    }
    return manifest;
  });

  /** Checks it by opening it: the databases as they were are in `into` afterwards. */
  const unpack = Effect.fnUntraced(function* (folder: string, into: string) {
    const manifest = yield* verify(folder);
    let known = true;
    for (const { database } of manifest.files) {
      const file = path.join(into, database);
      yield* stream((signal) =>
        NodeStreamPromises.pipeline(
          NodeFS.createReadStream(packed(folder, database)),
          NodeZlib.createGunzip(),
          NodeFS.createWriteStream(file, { mode: 0o600, flush: true }),
          { signal },
        ),
      ).pipe(
        Effect.andThen(inspect(file, database)),
        Effect.tap((looked) =>
          Effect.sync(() => {
            known &&= looked.known;
          }),
        ),
        Effect.mapError((cause) => new BackupUnusableError({ reason: "damaged", folder, cause })),
      );
    }
    if (!known) return yield* new BackupUnusableError({ reason: "newer", folder });
    return manifest;
  });

  const ownFolder = path.join(stateDir, "moorage", "backups");

  const check = Effect.fn("BackupSets.check")(function* (folder: string) {
    const into = yield* workFolder(ownFolder).pipe(Effect.orDie);
    return yield* unpack(folder, into);
  }, Effect.scoped);

  /** Whether anybody wrote here. What can't be read may be all there is, so it counts as theirs. */
  const hasOwnData = (name: DatabaseName) =>
    Effect.sync(() => {
      const file = path.join(stateDir, name);
      if (!NodeFS.existsSync(file)) return false;
      try {
        const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
        try {
          return database
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
            )
            .all()
            .map((row) => String(row.name))
            .filter((table) => table !== PARTS[name].table && !OWN_ROWS.includes(table))
            .some((table) => database.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get());
        } finally {
          database.close();
        }
      } catch {
        return true;
      }
    });

  /** Only the last connection may leave WAL. */
  const isInUse = (name: DatabaseName) =>
    Effect.sync(() => {
      const file = path.join(stateDir, name);
      if (!NodeFS.existsSync(file)) return false;
      try {
        const database = new NodeSqlite.DatabaseSync(file);
        try {
          database.exec("PRAGMA journal_mode = DELETE");
          return false;
        } finally {
          database.close();
        }
      } catch (cause) {
        return hasCode(cause, [5]);
      }
    });

  /** What `restored` becomes here: this version's steps, and the token that names this restore. */
  const prepare = Effect.fn("BackupSets.prepare")(
    function* (_file: string, name: DatabaseName, token: number) {
      const sql = yield* SqlClient.SqlClient;
      yield* PARTS[name].migrate;
      yield* sql.unsafe(`PRAGMA user_version = ${token}`);
    },
    (effect, file) =>
      effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: file, writerWorker: true }))),
  );

  const keepReplaced = Effect.fnUntraced(function* (into: string) {
    for (const name of MOORAGE_BACKUP_DATABASES) {
      const copy = path.join(into, name);
      yield* fs.writeFileString(copy, "", { mode: 0o600 });
      yield* Effect.acquireUseRelease(
        Effect.try({
          try: () => new NodeSqlite.DatabaseSync(path.join(stateDir, name), { readOnly: true }),
          catch: stepError,
        }),
        (database) =>
          Effect.uninterruptible(
            stream(() => NodeSqlite.backup(database, copy, { rate: PAGES_AT_ONCE })),
          ),
        (database) => Effect.sync(() => database.close()),
      );
    }
  });

  const restoring = yield* Semaphore.make(1);
  const restore = Effect.fn("BackupSets.restore")(
    function* (folder: string, { replace }: { readonly replace: boolean }) {
      const working = yield* restoringFolder;
      let replaced: string | null = null;
      let done = false;
      // One that was decided before must not be lost to this one.
      if (yield* isRestoreDecided)
        return yield* new BackupNotRestoredError({ reason: "unfinished" });
      yield* fs.remove(working, { recursive: true, force: true });
      yield* fs.makeDirectory(working, { recursive: true, mode: 0o700 });
      // Once it is decided, the folder is what the next start needs to finish it.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (yield* isRestoreDecided) return;
          yield* fs.remove(working, { recursive: true, force: true });
          if (replaced !== null && !done) yield* fs.remove(replaced, { recursive: true });
        }).pipe(Effect.ignore({ log: true })),
      );
      const manifest = yield* unpack(folder, working);
      const token = NodeCrypto.randomInt(1, 2 ** 31);
      for (const name of MOORAGE_BACKUP_DATABASES)
        yield* prepare(path.join(working, name), name, token);

      const hasOwn = Effect.gen(function* () {
        const own = yield* Effect.filter(MOORAGE_BACKUP_DATABASES, hasOwnData);
        if (own.length > 0 && !replace)
          return yield* new BackupNotRestoredError({ reason: "has-data" });
        return own.length > 0;
      });
      yield* hasOwn;
      /** Looks again: only now can nobody else write. */
      const keep = Effect.gen(function* () {
        if (!(yield* hasOwn)) return;
        const prefix = `replaced-${fileTime(yield* Clock.currentTimeMillis)}-`;
        replaced = yield* fs.makeTempDirectory({ directory: ownFolder, prefix });
      });

      const inUse = yield* Effect.filter(MOORAGE_BACKUP_DATABASES, isInUse);
      if (inUse.length === 0) {
        yield* keep;
        yield* decideRestore({ token, replaced }).pipe(Effect.andThen(finishRestore));
      } else {
        const lists = MOORAGE_BACKUP_DATABASES.map((name) => ({
          file: path.join(stateDir, name),
          fresh: path.join(working, name),
          state: PARTS[name].state,
        }));
        yield* replaceOpenLists(
          lists,
          token,
          Effect.gen(function* () {
            yield* keep;
            if (replaced !== null) yield* keepReplaced(replaced);
            yield* decideRestore({ token, replaced: null });
          }),
        );
        yield* fs.remove(working, { recursive: true });
      }
      done = true;
      yield* tellListsReplaced;
      return { manifest, replaced };
    },
    (effect) =>
      effect.pipe(
        Effect.catchIf(
          (cause) => !isUnusable(cause) && !isNotRestored(cause),
          Effect.fnUntraced(function* (cause) {
            const decided = yield* isRestoreDecided.pipe(Effect.orElseSucceed(() => true));
            return yield* new BackupNotRestoredError({
              reason: decided ? "unfinished" : hasCode(cause, [5, 6]) ? "in-use" : "failed",
              cause,
            });
          }),
        ),
        Effect.scoped,
        // Stopped between two commits it would leave the rest to the next start.
        Effect.uninterruptible,
        restoring.withPermit,
        Effect.provide(context),
      ),
  );

  const list = Effect.fn("BackupSets.list")(function* (into: string) {
    const names = yield* fs.readDirectory(into).pipe(Effect.orElseSucceed(() => []));
    const sets = yield* Effect.forEach(
      names.filter((name) => /^\d{4}-/.test(name)),
      (name) => {
        const folder = path.join(into, name);
        return readManifest(folder).pipe(
          Effect.map((manifest) => ({ folder, manifest })),
          Effect.option,
        );
      },
    );
    return sets.flatMap(Option.toArray).toSorted((a, b) => b.manifest.takenAt - a.manifest.takenAt);
  });

  const prune = Effect.fn("BackupSets.prune")(function* (into: string) {
    for (const { folder } of (yield* list(into)).slice(KEPT))
      yield* fs.remove(folder, { recursive: true }).pipe(Effect.ignore({ log: true }));
  });

  return BackupSets.of({ save, list, prune, verify, check, restore });
});

export const layer = Layer.effect(BackupSets, make);
