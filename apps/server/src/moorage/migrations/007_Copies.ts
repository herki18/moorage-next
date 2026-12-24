import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // What the server that keeps Products sent here. A row applies only while `session_id`, the link
  // that brought it, is live.
  yield* sql`
    CREATE TABLE copies_received (
      kind TEXT PRIMARY KEY,
      from_environment TEXT NOT NULL,
      from_label TEXT NOT NULL,
      session_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      body TEXT NOT NULL,
      blobs_json TEXT NOT NULL,
      changed_at INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE copy_blobs (
      digest TEXT PRIMARY KEY,
      bytes BLOB NOT NULL
    )
  `;
  // What the server that keeps Products knows of the copies on the computers it links to.
  // `digest` and `confirmed_at` are null while a computer has none.
  yield* sql`
    CREATE TABLE copies_sent (
      environment_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      digest TEXT,
      confirmed_at INTEGER,
      problem_json TEXT,
      PRIMARY KEY (environment_id, kind)
    )
  `;
});
