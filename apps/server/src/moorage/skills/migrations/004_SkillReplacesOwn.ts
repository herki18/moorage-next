import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Set where agents that get the skill do not see one of their own with the same name. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE skills ADD COLUMN replaces_own INTEGER NOT NULL DEFAULT 0`;
});
