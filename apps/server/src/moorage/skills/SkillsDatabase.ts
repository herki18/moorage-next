import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { makeLayerFromPath, makeLayerSetup } from "../../persistence/Sqlite.ts";
import { finishRestore } from "../backups/unfinishedRestore.ts";
import Migration0001 from "./migrations/001_Skills.ts";
import Migration0002 from "./migrations/002_SkillTrials.ts";
import Migration0003 from "./migrations/003_SkillBinaries.ts";
import Migration0004 from "./migrations/004_SkillReplacesOwn.ts";

const MIGRATIONS = {
  "1_Skills": Migration0001,
  "2_SkillTrials": Migration0002,
  "3_SkillBinaries": Migration0003,
  "4_SkillReplacesOwn": Migration0004,
};
const LATEST_MIGRATION = Object.keys(MIGRATIONS).length;
const MIGRATIONS_TABLE = "moorage_skills_migrations";
const SKILLS_DATABASE_FILE = "moorage-skills.sqlite";

/** For a backup, which works on a copy of this database without starting the part. */
export const SKILLS_STEPS = { table: MIGRATIONS_TABLE, names: Object.keys(MIGRATIONS) };

/** An older release is running on storage a newer one changed. It must not write to it. */
export class SkillsDatabaseNewerError extends Schema.TaggedError<SkillsDatabaseNewerError>()(
  "SkillsDatabaseNewerError",
  { found: Schema.Number, known: Schema.Number },
) {
  override get message(): string {
    return `${SKILLS_DATABASE_FILE} was written by a newer release (step ${this.found}, this one knows ${this.known}). Nothing in it was changed.`;
  }
}

/**
 * The Skills part's own database. Nothing else opens it, so Skills stays isolated from T3 tables
 * and backs up automatically via the `moorage-*.sqlite` companion database rule.
 */
export class SkillsDatabase extends Context.Service<
  SkillsDatabase,
  { readonly sql: SqlClient.SqlClient }
>()("t3/moorage/skills/SkillsDatabase") {}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Migrator.make({})({ loader: Migrator.fromRecord(MIGRATIONS), table: MIGRATIONS_TABLE });
  const [row] = yield* sql<{ readonly found: number }>`
    SELECT MAX(migration_id) AS found FROM ${sql(MIGRATIONS_TABLE)}
  `;
  const found = row?.found ?? 0;
  if (found > LATEST_MIGRATION) {
    return yield* new SkillsDatabaseNewerError({ found, known: LATEST_MIGRATION });
  }
}).pipe(Effect.withSpan("SkillsDatabase.migrate"));

const layerOver = <E, R>(client: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.effect(
    SkillsDatabase,
    Effect.map(SqlClient.SqlClient, (sql) => SkillsDatabase.of({ sql })),
  ).pipe(Layer.provide(client));

const layerSetup = makeLayerSetup(migrate);

export const layerMemory = layerOver(
  Layer.provideMerge(layerSetup, NodeSqliteClient.layer({ filename: ":memory:" })),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    yield* finishRestore;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerOver(
      makeLayerFromPath(() => layerSetup)(path.join(stateDir, SKILLS_DATABASE_FILE)),
    );
  }),
);
