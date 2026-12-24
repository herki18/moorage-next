import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Set for content that is not text, which is then read only by its digest. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE skill_blobs ADD COLUMN is_binary INTEGER NOT NULL DEFAULT 0`;
});
