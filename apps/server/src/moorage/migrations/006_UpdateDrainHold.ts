import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE update_drain_hold (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      held_until INTEGER NOT NULL
    )
  `;
});
