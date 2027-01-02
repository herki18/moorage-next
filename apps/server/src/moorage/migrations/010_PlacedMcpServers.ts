import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // What this computer's projects were given of the MCP servers of Products and Projects. T3 Code's
  // settings hold the servers themselves. `given` is the digest of the server as its owner has it,
  // `held` of the same one as the settings then held it, which tells it from one a person changed.
  yield* sql`
    CREATE TABLE placed_mcp_servers (
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('product', 'project')),
      owner_slug TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('given', 'own', 'removed')),
      given TEXT NOT NULL,
      held TEXT NOT NULL,
      PRIMARY KEY (project_id, name)
    )
  `;

  // Which keys this computer keeps for them; the keys are in the secret store.
  yield* sql`
    CREATE TABLE mcp_server_keys (
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('product', 'project')),
      owner_slug TEXT NOT NULL,
      name TEXT NOT NULL,
      variable TEXT NOT NULL,
      PRIMARY KEY (owner_kind, owner_slug, name, variable)
    )
  `;
});
