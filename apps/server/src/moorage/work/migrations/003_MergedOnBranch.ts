import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A commit also counts as merged once it is on the project's branch, with no pull request.
  yield* sql`ALTER TABLE work_merged_commits RENAME COLUMN pull_request TO reference`;
  yield* sql`
    ALTER TABLE work_merged_commits
    ADD COLUMN kind TEXT NOT NULL DEFAULT 'pull_request' CHECK (kind IN ('pull_request', 'commit'))
  `;

  // Nothing kept In progress before: a Ready Story or Bug with a landing that stands has started.
  const now = yield* Clock.currentTimeMillis;
  const by = '{"type":"agent","name":"Moorage"}';
  const hasStarted = (alias: string) =>
    sql.literal(`
    ${alias}.state = 'accepted' AND ${alias}.kind IN ('story', 'bug') AND ${alias}.archived = 0
    AND EXISTS (
      SELECT 1 FROM work_landings l WHERE l.item_id = ${alias}.id AND l.standing = 'current'
    )
  `);
  yield* sql`
    INSERT INTO work_timeline
      (item_id, sequence, from_state, to_state, revision, by_json, at, why, decision, fact_json)
    SELECT i.id,
      COALESCE((SELECT MAX(t.sequence) FROM work_timeline t WHERE t.item_id = i.id), 0) + 1,
      'accepted', 'in_progress', i.revision + 1, ${by}, ${now},
      'It had landings before Moorage kept In progress.', NULL, NULL
    FROM work_items i WHERE ${hasStarted("i")}
  `;
  yield* sql`
    UPDATE work_items
    SET state = 'in_progress', revision = revision + 1, touched = touched + 1, updated_at = ${now}
    WHERE ${hasStarted("work_items")}
  `;
});
