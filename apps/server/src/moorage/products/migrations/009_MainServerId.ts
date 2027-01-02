import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Names the job of main server and not this computer: it goes where this database goes.
  yield* sql`ALTER TABLE products_state ADD COLUMN main_server_id TEXT`;
  yield* sql`UPDATE products_state SET main_server_id = lower(hex(randomblob(16)))`;
});
