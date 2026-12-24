import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Only the same repository gets a removed Project's slug again (step 3), so its instructions can
  // wait for it under that slug. What an agent suggested meanwhile answers to nobody and goes.
  yield* sql`DROP TRIGGER instructions_project_removed`;
  yield* sql`
    CREATE TRIGGER instructions_project_removed AFTER DELETE ON projects BEGIN
      DELETE FROM instruction_suggestions
      WHERE owner_kind = 'project' AND owner_slug = OLD.slug;
    END
  `;
});
