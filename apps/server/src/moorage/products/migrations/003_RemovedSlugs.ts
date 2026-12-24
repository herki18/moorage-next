import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Skills and Work Items name a Product or Project by its slug, in databases this one can't reach.
  // So a removed one's slug is kept, and nothing else gets it and with it what was the old one's.
  yield* sql`
    CREATE TABLE removed_slugs (
      kind TEXT NOT NULL CHECK (kind IN ('product', 'project')),
      slug TEXT NOT NULL,
      repository_key TEXT,
      PRIMARY KEY (kind, slug)
    )
  `;
  yield* sql`
    CREATE TRIGGER products_slug_kept AFTER DELETE ON products BEGIN
      INSERT OR REPLACE INTO removed_slugs (kind, slug) VALUES ('product', OLD.slug);
    END
  `;
  yield* sql`
    CREATE TRIGGER projects_slug_kept AFTER DELETE ON projects BEGIN
      INSERT OR REPLACE INTO removed_slugs (kind, slug, repository_key)
      VALUES ('project', OLD.slug, OLD.repository_key);
    END
  `;
});
