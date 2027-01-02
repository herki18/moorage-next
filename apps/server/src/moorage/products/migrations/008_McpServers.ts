import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // `transport_json` names the keys a server needs and never holds one: each computer keeps its own.
  yield* sql`
    CREATE TABLE mcp_servers (
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('product', 'project')),
      owner_slug TEXT NOT NULL,
      name TEXT NOT NULL,
      transport_json TEXT NOT NULL,
      systems_json TEXT,
      revision INTEGER NOT NULL,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (owner_kind, owner_slug, name)
    )
  `;

  // A Product's servers one of its Projects does without, by name: the switch outlives a change of
  // the server, and a Project that moves to another Product keeps what it said no to.
  yield* sql`
    CREATE TABLE mcp_servers_off (
      project_slug TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (project_slug, name)
    )
  `;

  // As with instructions: a removed Project's wait under its slug for its repository (step 4).
  yield* sql`
    CREATE TRIGGER mcp_servers_product_removed AFTER DELETE ON products BEGIN
      DELETE FROM mcp_servers WHERE owner_kind = 'product' AND owner_slug = OLD.slug;
    END
  `;
});
