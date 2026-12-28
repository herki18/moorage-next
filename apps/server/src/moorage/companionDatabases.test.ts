// oxlint-disable-next-line effecttsgo/node-builtin-import -- another program that holds a database open.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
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
    const db = new NodeSqlite.DatabaseSync(file);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT NOT NULL);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
      INSERT INTO items (text) SELECT 'before the update' FROM n;
    `);
    db.close();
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
      db.exec(\`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, text TEXT NOT NULL);
        UPDATE items SET text = 'changed by the trial';
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
        INSERT INTO items (text) SELECT 'made by the trial' FROM n;
      \`);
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
  /** Ends once the old version is back and has exited. */
  const run = Effect.promise(async () => {
    await new Launcher(root, await readServiceState(statePath)).run().catch(() => undefined);
    const { activeVersion, update } = await readServiceState(statePath);
    assert.equal(activeVersion, "1.0.0");
    assert(update !== undefined && update.status !== "pending");
    return update;
  });
  return { root, statePath, dbPath, free, early, late, made, socket, run };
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

  it.effect("are put back after all when that was cut off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, statePath, dbPath, free, late, run } = yield* setup;
      const { id } = yield* run;
      const backups = path.join(root, "runtime", "db-backup");
      for (const entry of yield* fs.readDirectory(backups)) {
        yield* fs.rename(
          path.join(backups, entry),
          path.join(backups, entry.replace(".retained", "")),
        );
      }
      yield* fs.writeFileString(restoreMarkerPath(root, id), "");
      yield* fs.writeFileString(free, "");
      yield* fs.writeFileString(`${late}.restore-${id}.moorage-products.sqlite`, "half a copy");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: { id, fromVersion: "1.0.0", targetVersion: "1.1.0", dbPath, status: "pending" },
        }),
      );
      assert.equal((yield* run).reason, "rollback-interrupted");
      assert.deepEqual(items(free), [before]);
      assert.deepEqual(items(late), [before]);
      const left = yield* fs.readDirectory(path.dirname(late));
      assert.deepEqual(
        left.filter((name) => name.includes(".restore-")),
        [],
      );
    }),
  );
});
