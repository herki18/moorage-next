import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A row with no checkout is the person's choice of no default on that computer, until they
  // choose one or a new checkout is made there. SQLite cannot drop NOT NULL in place.
  yield* sql`
    CREATE TABLE default_checkouts_next (
      project_slug TEXT NOT NULL REFERENCES projects (slug) ON DELETE CASCADE,
      environment_id TEXT NOT NULL,
      project_id TEXT,
      workspace_root TEXT,
      PRIMARY KEY (project_slug, environment_id)
    )
  `;
  yield* sql`INSERT INTO default_checkouts_next SELECT * FROM default_checkouts`;
  yield* sql`DROP TABLE default_checkouts`;
  yield* sql`ALTER TABLE default_checkouts_next RENAME TO default_checkouts`;
});
