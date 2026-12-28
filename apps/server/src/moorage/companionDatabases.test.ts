// oxlint-disable-next-line effecttsgo/node-builtin-import -- another program that holds a database open.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import {
  Launcher,
  readServiceState,
  restoreMarkerPath,
  writeServiceState,
} from "../serviceLauncher.ts";

const once = async (child: NodeChildProcess.ChildProcess, event: string) =>
  (await NodeEvents.EventEmitter.once(child, event))[0];

/** Has `early` open from before the update, with content only in its WAL, and `late` once asked. */
const openInAnotherProcess = async (early: string, late: string, socket: string) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createServer } from "node:net";
       import { DatabaseSync } from "node:sqlite";
       const [early, late, socket] = ${JSON.stringify([early, late, socket])};
       const opened = [new DatabaseSync(early)];
       opened[0].exec("INSERT INTO items (text) VALUES ('only in the WAL')");
       createServer((connection) => {
         opened.push(new DatabaseSync(late));
         opened[1].prepare("SELECT count(*) FROM items").get();
         connection.end("open");
       }).listen(socket, () => process.send("ready"));
       process.on("message", () => {
         for (const db of opened) try { db.close(); } catch {}
         process.exit(0);
       });`,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  await once(child, "message");
  return {
    close: async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.send("close");
      await exited;
    },
  };
};

const items = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok", dbPath);
    return db.prepare("SELECT text, count(*) AS n FROM items GROUP BY text ORDER BY text").all();
  } finally {
    db.close();
  }
};

/** What the new version does to each database, those it makes included. */
const TRIAL_SQL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, text TEXT NOT NULL);
  UPDATE items SET text = 'changed by the trial';
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
  INSERT INTO items (text) SELECT 'made by the trial' FROM n;
`;

const execute = (dbPath: string, sql: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-undone-update-" });
  const statePath = path.join(root, "runtime", "service-state.json");
  const folder = path.join(root, "userdata");
  const dbPath = path.join(folder, "statev2.sqlite");
  const free = path.join(folder, "moorage.sqlite");
  const early = path.join(folder, "moorage-work.sqlite");
  const late = path.join(folder, "moorage-products.sqlite");
  const made = path.join(folder, "moorage-new.sqlite");
  const socket = path.join(root, "other-program");
  yield* fs.makeDirectory(folder);
  for (const file of [dbPath, free, early, late]) {
    execute(
      file,
      `PRAGMA journal_mode = WAL;
       CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT NOT NULL);
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO items (text) SELECT 'before the update' FROM n;`,
    );
  }
  const child = `
import { connect } from "node:net";
import { DatabaseSync } from "node:sqlite";
const { update } = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(dbPath)} });
  setInterval(() => {}, 1_000);
} else {
  if (update.status === "pending") {
    await new Promise((done) =>
      connect(${JSON.stringify(socket)}).on("error", () => {}).on("close", done).resume());
    for (const file of ${JSON.stringify([dbPath, free, early, late, made])}) {
      const db = new DatabaseSync(file);
      db.exec(${JSON.stringify(TRIAL_SQL)});
      db.close();
    }
  }
  process.exit(update.status === "pending" ? 1 : 0);
}`;
  for (const version of ["1.0.0", "1.1.0"]) {
    const versionDir = path.join(root, "runtime", "versions", version);
    yield* fs.makeDirectory(versionDir, { recursive: true });
    yield* fs.writeFileString(path.join(versionDir, "t3"), `#!${process.execPath}\n${child}`);
    yield* fs.chmod(path.join(versionDir, "t3"), 0o755);
    yield* fs.writeFileString(path.join(versionDir, ".install-complete"), `${version}\n`);
  }
  yield* Effect.promise(() =>
    writeServiceState(statePath, { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" }),
  );
  /** The files in the data folder each time the launcher looks whether the disk has room. */
  const foundAtSpaceCheck: Array<ReadonlyArray<string>> = [];
  const readStartFreeBytes = async () => {
    foundAtSpaceCheck.push(NodeFS.readdirSync(folder));
    return Infinity;
  };
  /** Ends once the old version is back and has exited. */
  const run = Effect.promise(async () => {
    await new Launcher(root, await readServiceState(statePath), { readStartFreeBytes })
      .run()
      .catch(() => undefined);
    const { activeVersion, update } = await readServiceState(statePath);
    assert.equal(activeVersion, "1.0.0");
    assert(update !== undefined && update.status !== "pending");
    return update;
  });
  return { root, statePath, dbPath, free, early, late, made, socket, run, foundAtSpaceCheck };
});

const before = { text: "before the update", n: 500 };

it.layer(NodeServices.layer)("our databases after an undone update", (it) => {
  it.effect("are as before it, also while another program has them open", () =>
    Effect.gen(function* () {
      const { early, free, late, made, run, socket } = yield* setup;
      const other = yield* Effect.acquireRelease(
        Effect.promise(() => openInAnotherProcess(early, late, socket)),
        ({ close }) => Effect.promise(close),
      );
      assert.equal((yield* run).status, "rolled-back");
      yield* Effect.promise(other.close);
      assert.deepEqual(items(free), [before]);
      assert.deepEqual(items(early), [before, { text: "only in the WAL", n: 1 }]);
      assert.deepEqual(items(late), [before]);
      assert.deepEqual(items(made), [{ text: "made by the trial", n: 5000 }]);
    }),
  );

  it.effect.each([
    { cutOff: "before all were saved", by: "this release" },
    { cutOff: "in the trial", by: "this release" },
    { cutOff: "in the undo", by: "this release" },
    { cutOff: "in the trial", by: "a release before 29 December 2026" },
    { cutOff: "in the undo", by: "a release before 29 December 2026" },
  ])("are as before an update by $by that was cut off $cutOff", ({ cutOff, by }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, statePath, dbPath, free, early, late, made, run, foundAtSpaceCheck } =
        yield* setup;
      const id = "update-1";
      const backups = path.join(root, "runtime", "db-backup");
      const mark = path.join(backups, `${id}.moorage`);
      const save = Effect.fn(function* (file: string, suffix: "" | "-wal") {
        const copy =
          file === dbPath
            ? path.join(backups, id, `database${suffix}`)
            : by === "this release"
              ? path.join(backups, `${id}.${path.basename(file)}`, `database${suffix}`)
              : path.join(mark, `${path.basename(file)}${suffix}`);
        yield* fs.makeDirectory(path.dirname(copy), { recursive: true });
        yield* fs.copyFile(`${file}${suffix}`, copy);
      });
      const writer = new NodeSqlite.DatabaseSync(early);
      writer.exec("INSERT INTO items (text) VALUES ('only in the WAL')");
      yield* save(dbPath, "");
      yield* save(free, "");
      if (cutOff !== "before all were saved") {
        yield* save(early, "");
        yield* save(early, "-wal");
        yield* save(late, "");
        yield* fs.makeDirectory(mark, { recursive: true });
      }
      writer.close();
      // As old as a copy that was being dropped, after which another server went on.
      if (cutOff === "before all were saved") {
        execute(path.join(backups, `${id}.moorage.sqlite`, "database"), "DELETE FROM items");
      }
      if (cutOff !== "before all were saved") {
        for (const file of [dbPath, free, early, late, made]) execute(file, TRIAL_SQL);
      }
      if (cutOff === "in the undo") {
        yield* fs.writeFileString(restoreMarkerPath(root, id), "");
        yield* fs.writeFileString(free, "");
        if (by === "this release") {
          yield* fs.writeFileString(`${late}.restore-${id}.moorage-products.sqlite`, "half a copy");
        }
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: { id, fromVersion: "1.0.0", targetVersion: "1.1.0", dbPath, status: "pending" },
        }),
      );
      assert.equal(
        (yield* run).reason,
        cutOff === "in the undo" ? "rollback-interrupted" : "candidate-exited:1",
      );
      for (const file of [dbPath, free, late]) assert.deepEqual(items(file), [before], file);
      assert.deepEqual(items(early), [before, { text: "only in the WAL", n: 1 }]);
      // Made by the update, so nothing is put back: as the last trial left it.
      assert.deepEqual(items(made), [
        ...(cutOff === "in the trial" ? [{ text: "changed by the trial", n: 5000 }] : []),
        { text: "made by the trial", n: 5000 },
      ]);
      // A half-made copy could take the very room that the launcher waits for.
      assert.notInclude(foundAtSpaceCheck[0]?.join(), ".restore-");
      const left = yield* fs.readDirectory(backups);
      assert.deepEqual(
        left.filter((name) => !name.endsWith(".retained")),
        [],
      );
    }),
  );
});
