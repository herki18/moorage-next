import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Checkouts a person took off a Project. Their T3 Code project, folder and threads stay.
  yield* sql`
    CREATE TABLE forgotten_checkouts (
      project_slug TEXT NOT NULL REFERENCES projects (slug) ON DELETE CASCADE,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (project_slug, environment_id, project_id)
    )
  `;
});
