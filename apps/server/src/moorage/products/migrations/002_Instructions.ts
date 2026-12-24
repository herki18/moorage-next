import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE instructions_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`INSERT INTO instructions_state (id) VALUES (1)`;

  // Every save is a row of its own; the highest version is the one in use. Empty text ends them.
  yield* sql`
    CREATE TABLE instructions (
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('product', 'project')),
      owner_slug TEXT NOT NULL,
      version INTEGER NOT NULL,
      text TEXT NOT NULL,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (owner_kind, owner_slug, version)
    )
  `;

  // An agent's new text for them. A row stays once it is decided, and goes when a newer one of the
  // same thread takes its place.
  yield* sql`
    CREATE TABLE instruction_suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('product', 'project')),
      owner_slug TEXT NOT NULL,
      base INTEGER NOT NULL,
      text TEXT NOT NULL,
      reason TEXT NOT NULL,
      by_json TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'approved', 'rejected')),
      decided_at INTEGER
    )
  `;
  yield* sql`
    CREATE INDEX instruction_suggestions_waiting
    ON instruction_suggestions (owner_kind, owner_slug) WHERE state = 'waiting'
  `;

  // A slug is free again once its Product or Project is removed, and the next one to get it must
  // not find the old one's text.
  yield* sql`
    CREATE TRIGGER instructions_product_removed AFTER DELETE ON products BEGIN
      DELETE FROM instructions WHERE owner_kind = 'product' AND owner_slug = OLD.slug;
      DELETE FROM instruction_suggestions
      WHERE owner_kind = 'product' AND owner_slug = OLD.slug;
    END
  `;
  yield* sql`
    CREATE TRIGGER instructions_project_removed AFTER DELETE ON projects BEGIN
      DELETE FROM instructions WHERE owner_kind = 'project' AND owner_slug = OLD.slug;
      DELETE FROM instruction_suggestions
      WHERE owner_kind = 'project' AND owner_slug = OLD.slug;
    END
  `;
});
