import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A row each time what a thread gets changes. `received_json` holds the whole texts: a thread on a
  // server that keeps no Products can't look an older version up.
  yield* sql`
    CREATE TABLE thread_instructions (
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      received_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, sequence)
    )
  `;
});
