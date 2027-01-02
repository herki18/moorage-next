import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Both set while the newest versions are only for one Project: every other place stays at `trial_rev`. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE skills ADD COLUMN trial_project TEXT`;
  yield* sql`ALTER TABLE skills ADD COLUMN trial_rev INTEGER`;
});
