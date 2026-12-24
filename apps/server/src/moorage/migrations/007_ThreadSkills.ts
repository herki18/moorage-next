import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A row each time the skills a thread's turn works with change. Here and not beside the skills, as
  // a computer that only has a copy of them keeps no skills database.
  yield* sql`
    CREATE TABLE thread_skills (
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      given_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, sequence)
    )
  `;
});
