import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The words a comment is about. A spot can point elsewhere once the page reflows; words don't.
  yield* sql`ALTER TABLE artifact_comments ADD COLUMN quote TEXT`;
});
