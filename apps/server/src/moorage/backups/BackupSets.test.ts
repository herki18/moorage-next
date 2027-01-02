// oxlint-disable effecttsgo/node-builtin-import -- damages files and databases as a disk or a newer version would.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { copyDigest } from "../copies/copyDigest.ts";
import { fill, modeOf, rowsIn, setsOn, startLists, stateDirOf } from "./backups.testkit.ts";

const run = <A, E>(test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof make>>>) =>
  Effect.scoped(test).pipe(Effect.provide(NodeServices.layer));

const make = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-backups-" });
  return { studio: NodePath.join(home, "studio"), fresh: NodePath.join(home, "fresh"), home };
});

/** Repacks a database of a set after `change`, as a version that made it so would have. */
const rewrite = (
  folder: string,
  name: string,
  change: (database: NodeSqlite.DatabaseSync) => void,
) => {
  const file = NodePath.join(folder, `${name}.gz`);
  const plain = NodePath.join(folder, name);
  NodeFS.writeFileSync(plain, NodeZlib.gunzipSync(NodeFS.readFileSync(file)));
  const database = new NodeSqlite.DatabaseSync(plain);
  change(database);
  database.close();
  const bytes = NodeZlib.gzipSync(NodeFS.readFileSync(plain));
  NodeFS.writeFileSync(file, bytes);
  NodeFS.rmSync(plain);
  const manifestFile = NodePath.join(folder, "manifest.json");
  const manifest = JSON.parse(NodeFS.readFileSync(manifestFile, "utf8"));
  Object.assign(
    manifest.files.find((entry: { database: string }) => entry.database === name),
    { bytes: bytes.byteLength, sha256: copyDigest(bytes) },
  );
  NodeFS.writeFileSync(manifestFile, JSON.stringify(manifest));
};

it.effect("puts every row back on an empty server, saved while the lists were in use", () =>
  run(
    Effect.gen(function* () {
      const { studio, fresh, home } = yield* make();
      const sets = yield* setsOn(studio);
      const into = NodePath.join(home, "kept");
      const { set, before } = yield* Effect.scoped(
        Effect.gen(function* () {
          const lists = yield* startLists(studio);
          const { project } = yield* fill(lists);
          const before = rowsIn(stateDirOf(studio));
          const set = yield* sets.save({ into, from: "Studio" });
          // What comes after it is not in it.
          yield* lists.work.create(
            { project: project.slug, kind: "story", title: "Later" },
            { type: "person", name: null },
          );
          return { set, before };
        }),
      );
      assert.deepEqual(NodeFS.readdirSync(into), [set.manifest.id]);
      assert.strictEqual(modeOf(set.folder), 0o700);
      for (const file of NodeFS.readdirSync(set.folder))
        assert.strictEqual(modeOf(NodePath.join(set.folder, file)), 0o600, file);
      assert.deepEqual(yield* sets.list(into), [set]);

      // Started once, so it has databases, with an id of its own.
      const mainServerId = yield* Effect.scoped(
        Effect.flatMap(startLists(fresh), ({ products }) => products.mainServerId),
      );
      assert.notStrictEqual(mainServerId, set.manifest.mainServer);
      const onFresh = yield* setsOn(fresh);
      assert.isNull((yield* onFresh.restore(set.folder, { replace: false })).replaced);
      assert.deepEqual(rowsIn(stateDirOf(fresh)), before);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(stateDirOf(fresh), "moorage/backups")), []);
      for (const name of ["work", "skills", "products"])
        assert.strictEqual(
          modeOf(NodePath.join(stateDirOf(fresh), `moorage-${name}.sqlite`)),
          0o600,
        );

      const restored = yield* startLists(fresh);
      assert.strictEqual(yield* restored.products.mainServerId, set.manifest.mainServer);
      const { items } = yield* restored.work.list;
      assert.deepEqual(
        items.map(({ title, state }) => [title, state]),
        [["A link ends", "accepted"]],
      );
    }),
  ),
);

it.effect("replaces a server's own lists only when told to, never under it, and keeps them", () =>
  run(
    Effect.gen(function* () {
      const { studio, fresh, home } = yield* make();
      yield* Effect.scoped(Effect.flatMap(startLists(studio), fill));
      const set = yield* (yield* setsOn(studio)).save({ into: home, from: "Studio" });
      const sets = yield* setsOn(fresh);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const lists = yield* startLists(fresh);
          const inUse = yield* sets.restore(set.folder, { replace: false }).pipe(Effect.flip);
          assert.strictEqual(inUse.reason, "in-use");
          yield* lists.products.addProduct({ name: "Other" });
          const own = yield* sets.restore(set.folder, { replace: false }).pipe(Effect.flip);
          assert.strictEqual(own.reason, "has-data");
          const both = yield* sets.restore(set.folder, { replace: true }).pipe(Effect.flip);
          assert.strictEqual(both.reason, "in-use");
        }),
      );
      const before = rowsIn(stateDirOf(fresh));
      assert.strictEqual(
        (yield* sets.restore(set.folder, { replace: false }).pipe(Effect.flip)).reason,
        "has-data",
      );
      assert.deepEqual(rowsIn(stateDirOf(fresh)), before);

      const { replaced } = yield* sets.restore(set.folder, { replace: true });
      assert.deepEqual(rowsIn(stateDirOf(fresh)), rowsIn(stateDirOf(studio)));
      assert.deepEqual(rowsIn(replaced!), before);

      // A database that can't be read may be all there is.
      NodeFS.writeFileSync(NodePath.join(stateDirOf(fresh), "moorage-work.sqlite"), "gone wrong");
      const unread = yield* sets.restore(set.folder, { replace: false }).pipe(Effect.flip);
      assert.strictEqual(unread.reason, "has-data");
      yield* sets.restore(set.folder, { replace: true });
      assert.deepEqual(rowsIn(stateDirOf(fresh)), rowsIn(stateDirOf(studio)));
    }),
  ),
);

it.effect(
  "refuses a set that is incomplete, damaged or from a newer version, and changes nothing",
  () =>
    run(
      Effect.gen(function* () {
        const { studio, fresh, home } = yield* make();
        yield* Effect.scoped(Effect.flatMap(startLists(studio), fill));
        const set = yield* (yield* setsOn(studio)).save({ into: home, from: "Studio" });
        const sets = yield* setsOn(fresh);
        const work = (folder: string) => NodePath.join(folder, "moorage-work.sqlite.gz");
        const manifest = (folder: string) => NodePath.join(folder, "manifest.json");
        const cases: ReadonlyArray<readonly [string, (folder: string) => void]> = [
          ["incomplete", (folder) => NodeFS.rmSync(work(folder))],
          ["incomplete", (folder) => NodeFS.rmSync(manifest(folder))],
          ["damaged", (folder) => NodeFS.truncateSync(work(folder), 100)],
          [
            "damaged",
            (folder) => {
              const bytes = NodeFS.readFileSync(work(folder));
              bytes[bytes.length >> 1]! ^= 1;
              NodeFS.writeFileSync(work(folder), bytes);
            },
          ],
          ["damaged", (folder) => NodeFS.writeFileSync(manifest(folder), "{")],
          [
            "newer",
            (folder) =>
              rewrite(folder, "moorage-work.sqlite", (database) =>
                database.exec(
                  "INSERT INTO moorage_work_migrations (migration_id, name) VALUES (900, 'Later')",
                ),
              ),
          ],
          [
            "newer",
            (folder) =>
              NodeFS.writeFileSync(
                manifest(folder),
                NodeFS.readFileSync(manifest(folder), "utf8").replace(`"format":1`, `"format":2`),
              ),
          ],
        ];
        for (const [index, [reason, spoil]] of cases.entries()) {
          const folder = NodePath.join(home, `spoiled-${index}`);
          NodeFS.cpSync(set.folder, folder, { recursive: true });
          spoil(folder);
          const checked = yield* sets.check(folder).pipe(Effect.flip);
          assert.strictEqual(checked.reason, reason, `case ${index}`);
          const refused = yield* sets.restore(folder, { replace: true }).pipe(Effect.flip);
          assert.strictEqual(refused.reason, reason, `case ${index}`);
        }
        assert.isFalse(NodeFS.existsSync(NodePath.join(stateDirOf(fresh), "moorage-work.sqlite")));
        // A damaged database is not saved as if it were whole.
        NodeFS.writeFileSync(
          NodePath.join(stateDirOf(studio), "moorage-work.sqlite"),
          "gone wrong",
        );
        const unsaved = yield* (yield* setsOn(studio))
          .save({ into: home, from: "Studio" })
          .pipe(Effect.flip);
        assert.strictEqual(unsaved.reason, "damaged");
        assert.lengthOf(yield* sets.list(home), 1);
      }),
    ),
);
