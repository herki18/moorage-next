import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // What an artifact says, for the search. One without a row was not read yet; '' has no words.
  yield* sql`
    CREATE TABLE artifact_texts (
      number INTEGER PRIMARY KEY REFERENCES artifacts (number) ON DELETE CASCADE,
      text TEXT NOT NULL,
      text_search TEXT NOT NULL
    )
  `;
});
