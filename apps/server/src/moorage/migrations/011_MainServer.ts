import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // On a linked computer: the server that has the job of main server. `id` belongs to the job and
  // not to the computer, and is null until that server is new enough to send it. The row outlives
  // the copies, so an agent still hears which server is away.
  yield* sql`
    CREATE TABLE main_server (
      one INTEGER PRIMARY KEY CHECK (one = 1),
      id TEXT,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      session_id TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT INTO main_server (one, environment_id, label, session_id)
    SELECT 1, from_environment, from_label, session_id FROM copies_received
    ORDER BY confirmed_at DESC LIMIT 1
  `;
  // On the main server: what linked servers asked it to save. `answer_json` is null from when the
  // request began until it was answered.
  yield* sql`
    CREATE TABLE answered_requests (
      id TEXT PRIMARY KEY,
      answer_json TEXT,
      at INTEGER NOT NULL
    )
  `;
});
