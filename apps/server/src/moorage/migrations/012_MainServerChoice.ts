import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The row now says on every server which one is the main server, this one too. `decided` is 0 on a
  // row from before, when a server went by its operating system instead: the next start decides it
  // once. `session_id` is empty where no link of the main server brought it.
  yield* sql`ALTER TABLE main_server ADD COLUMN decided INTEGER NOT NULL DEFAULT 0`;
  // When a person gave it the job, and the other lists they left for that.
  yield* sql`ALTER TABLE main_server ADD COLUMN chosen_at INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE main_server ADD COLUMN over_json TEXT NOT NULL DEFAULT '[]'`;
  // A person ended the link to it. The row stays, or this server would start lists of its own.
  yield* sql`ALTER TABLE main_server ADD COLUMN ended INTEGER NOT NULL DEFAULT 0`;
});
