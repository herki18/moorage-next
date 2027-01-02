import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface OpenList {
  /** The database in use. */
  readonly file: string;
  /** What it becomes, with the same steps. */
  readonly fresh: string;
  /** Its table with the number apps read it again by. */
  readonly state: string;
}

const replaceRows = Effect.fn("moorage.replaceRows")(function* (
  sql: SqlClient.SqlClient,
  state: string,
  token: number,
) {
  const [before] = yield* sql<{ readonly list_revision: number }>`
    SELECT list_revision FROM main.${sql(state)}
  `;
  // They would write down what goes here as removed by a person.
  const triggers = yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'
  `;
  yield* Effect.forEach(triggers, ({ name }) => sql`DROP TRIGGER main.${sql(name)}`);
  // `sqlite_sequence` comes along: an id that was given never comes to mean something else.
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM main.sqlite_schema
    WHERE type = 'table' AND (name NOT LIKE 'sqlite\\_%' ESCAPE '\\' OR name = 'sqlite_sequence')
  `;
  for (const { name } of tables) {
    const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${name}, 'main')
    `;
    const named = sql.csv(columns.map((column) => sql`${sql(column.name)}`));
    yield* sql`DELETE FROM main.${sql(name)}`;
    yield* sql`INSERT INTO main.${sql(name)} (${named}) SELECT ${named} FROM fresh.${sql(name)}`;
  }
  yield* Effect.forEach(triggers, (trigger) => sql.unsafe(trigger.sql));
  // Apps read a list again when its number is another one, and it must not be one they had.
  yield* sql`
    UPDATE main.${sql(state)}
    SET list_revision = max(list_revision, ${before?.list_revision ?? 0}) + 1
  `;
  yield* sql.unsafe(`PRAGMA main.user_version = ${token}`);
});

/**
 * Replaces the rows of all `lists` while a server has them open. It holds the right to write on
 * every one of them from before `decide` until all are committed, so nobody saves anything in
 * between. Nothing changes when `decide` fails or a write elsewhere does not end in time.
 */
export const replaceOpenLists = Effect.fn("moorage.replaceOpenLists")(function* <E, R>(
  lists: ReadonlyArray<OpenList>,
  token: number,
  decide: Effect.Effect<void, E, R>,
) {
  const opened = yield* Effect.forEach(lists, ({ file, fresh, state }) =>
    Effect.gen(function* () {
      const services = yield* Layer.build(
        NodeSqliteClient.layer({ filename: file, writerWorker: true }),
      );
      const sql = Context.get(services, SqlClient.SqlClient);
      yield* sql`PRAGMA busy_timeout = 5000`;
      // Every row is replaced, and the ones from elsewhere fit each other as they are.
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`ATTACH ${fresh} AS fresh`;
      return { sql, state };
    }),
  );
  const written = Effect.forEach(opened, ({ sql, state }) => replaceRows(sql, state, token), {
    discard: true,
  }).pipe(Effect.andThen(decide));
  yield* opened.reduceRight<Effect.Effect<void, E | Effect.Error<typeof written>, R>>(
    (inner, { sql }) => sql.withTransaction(inner),
    written,
  );
}, Effect.scoped);
