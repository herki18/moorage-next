import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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

  // An agent's new text for them, until a person decides on it or a newer one of its thread takes
  // its place. AUTOINCREMENT: an id never comes to mean another text.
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
      replaces INTEGER NOT NULL DEFAULT 0,
      UNIQUE (owner_kind, owner_slug, thread_id)
    )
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
