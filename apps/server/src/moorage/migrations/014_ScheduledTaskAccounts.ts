import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Beside T3 Code's `scheduled_tasks`, whose steps it numbers itself. A task without a row never
  // had the setting on. `ran_on` counts only while `ran_at` is still the task's last run.
  yield* sql`
    CREATE TABLE scheduled_task_accounts (
      task_id TEXT PRIMARY KEY,
      use_another INTEGER NOT NULL,
      ran_on TEXT,
      ran_at TEXT
    )
  `;
});
