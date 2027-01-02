// oxlint-disable effecttsgo/node-builtin-import -- reads whole databases as another program would.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MOORAGE_BACKUP_DATABASES } from "@t3tools/contracts/moorageBackups";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as InstructionStore from "../products/InstructionStore.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillsDatabase from "../skills/SkillsDatabase.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import * as WorkDatabase from "../work/WorkDatabase.ts";
import * as WorkStore from "../work/WorkStore.ts";
import * as BackupSets from "./BackupSets.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };

const layerLists = Layer.merge(WorkStore.layer, SkillStore.layer).pipe(
  Layer.provideMerge(Layer.merge(ProductStore.layer, InstructionStore.layer)),
  Layer.provide(Layer.mergeAll(WorkDatabase.layer, SkillsDatabase.layer, ProductsDatabase.layer)),
);
const layerConfig = (baseDir: string) =>
  ServerConfig.layerTest(process.cwd(), baseDir).pipe(
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
  );

export const stateDirOf = (baseDir: string) => NodePath.join(baseDir, "userdata");

export const setsOn = (baseDir: string) =>
  Effect.map(
    Layer.build(Layer.fresh(BackupSets.layer.pipe(Layer.provide(layerConfig(baseDir))))),
    (services) => Context.get(services, BackupSets.BackupSets),
  );

/** The lists of a main server, open on its disk until the scope closes. */
export const startLists = (baseDir: string) =>
  Effect.map(
    Layer.build(Layer.fresh(layerLists.pipe(Layer.provideMerge(layerConfig(baseDir))))),
    (services) => ({
      work: Context.get(services, WorkStore.WorkStore),
      skills: Context.get(services, SkillStore.SkillStore),
      products: Context.get(services, ProductStore.ProductStore),
      instructions: Context.get(services, InstructionStore.InstructionStore),
    }),
  );
export type Lists = Effect.Success<ReturnType<typeof startLists>>;

/** A Product with instructions, a decided item and a skill with two versions. */
export const fill = Effect.fn(function* ({ work, skills, products, instructions }: Lists) {
  const product = yield* products.addProduct({ name: "Wayfarer", areas: ["sharing"] });
  const project = yield* products.addProject({
    product: product.slug,
    repository: "github.com/example/wayfarer-app",
  });
  const owner = { kind: "project" as const, slug: project.slug };
  yield* instructions.save({ owner, text: "Write short names.", expectedVersion: 0 }, PERSON);
  const story = yield* work.create(
    { project: project.slug, kind: "story", title: "A link ends", area: "sharing" },
    PERSON,
  );
  yield* work.decide(
    {
      number: story.number,
      expectedRevision: story.revision,
      decision: "accept",
      words: "Yes, build it.",
    },
    PERSON,
  );
  const files = (text: string) => [
    {
      path: "SKILL.md",
      text: `---\nname: trips\ndescription: Trips\n---\n\n${text}\n`,
      executable: false,
    },
  ];
  const skill = yield* skills.create(
    { name: "trips", scope: { kind: "product", slug: product.slug }, files: files("One") },
    PERSON,
  );
  return { story, skill, project };
});

/** Every row of every table, by the table's name. */
export const rowsIn = (folder: string) =>
  Object.fromEntries(
    MOORAGE_BACKUP_DATABASES.flatMap((name) => {
      const database = new NodeSqlite.DatabaseSync(NodePath.join(folder, name), { readOnly: true });
      try {
        return database
          .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'")
          .all()
          .map((table) => [
            `${name}/${String(table.name)}`,
            database.prepare(`SELECT * FROM "${String(table.name)}"`).all(),
          ]);
      } finally {
        database.close();
      }
    }),
  );

export const modeOf = (file: string) => NodeFS.statSync(file).mode & 0o777;
