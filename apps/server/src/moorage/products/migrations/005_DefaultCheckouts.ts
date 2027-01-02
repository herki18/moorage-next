import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One per Project per computer: the checkout its new threads start in.
  yield* sql`
    CREATE TABLE default_checkouts (
      project_slug TEXT NOT NULL REFERENCES projects (slug) ON DELETE CASCADE,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      PRIMARY KEY (project_slug, environment_id)
    )
  `;
});
