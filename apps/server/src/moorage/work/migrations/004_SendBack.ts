import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Merged work that turns out wrong goes back to In progress.
  yield* sql`
    UPDATE work_kind_states SET moves_json = json_insert(moves_json, '$[#]', 'in_progress')
    WHERE kind IN ('story', 'bug') AND key IN ('landed', 'on_dev', 'released')
  `;
});
