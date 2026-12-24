import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE skill_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      list_revision INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`INSERT INTO skill_state (id) VALUES (1)`;

  yield* sql`
    CREATE TABLE skills (
      name TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('shared', 'product', 'project')),
      scope_slug TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL,
      head_rev INTEGER NOT NULL,
      head_digest TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      retired_at INTEGER,
      source_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE skill_blobs (
      digest TEXT PRIMARY KEY,
      content BLOB NOT NULL,
      byte_length INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE skill_revisions (
      skill_name TEXT NOT NULL REFERENCES skills(name) ON DELETE CASCADE,
      rev INTEGER NOT NULL,
      digest TEXT NOT NULL,
      description TEXT NOT NULL,
      file_count INTEGER NOT NULL,
      total_bytes INTEGER NOT NULL,
      has_scripts INTEGER NOT NULL DEFAULT 0,
      notices_json TEXT NOT NULL DEFAULT '[]',
      actor_json TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      reviewed_at INTEGER,
      reviewed_by_json TEXT,
      PRIMARY KEY (skill_name, rev)
    )
  `;

  yield* sql`
    CREATE TABLE skill_revision_files (
      skill_name TEXT NOT NULL,
      rev INTEGER NOT NULL,
      path TEXT NOT NULL,
      blob_digest TEXT NOT NULL REFERENCES skill_blobs(digest),
      executable INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (skill_name, rev, path),
      FOREIGN KEY (skill_name, rev) REFERENCES skill_revisions(skill_name, rev) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE skill_bindings (
      skill_name TEXT NOT NULL REFERENCES skills(name) ON DELETE CASCADE,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('everywhere', 'product', 'project')),
      target_slug TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL CHECK (mode IN ('listed', 'on_request', 'off')),
      pinned_rev INTEGER,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (skill_name, target_kind, target_slug),
      FOREIGN KEY (skill_name, pinned_rev) REFERENCES skill_revisions(skill_name, rev)
    )
  `;

  // `scope_*` only for a new skill, and `files_json` only while it waits: decided ones keep none.
  yield* sql`
    CREATE TABLE skill_proposals (
      id TEXT PRIMARY KEY,
      skill_name TEXT NOT NULL,
      is_new INTEGER NOT NULL DEFAULT 0,
      base_revision INTEGER,
      scope_kind TEXT CHECK (scope_kind IN ('shared', 'product', 'project')),
      scope_slug TEXT,
      description TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      digest TEXT NOT NULL,
      files_json TEXT,
      notices_json TEXT NOT NULL DEFAULT '[]',
      warnings_json TEXT NOT NULL DEFAULT '[]',
      source_commit TEXT,
      changed_here INTEGER NOT NULL DEFAULT 0,
      actor_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_by_json TEXT,
      resolution_note TEXT NOT NULL DEFAULT '',
      published_rev INTEGER
    )
  `;

  yield* sql`
    CREATE INDEX idx_skill_proposals_skill_status
    ON skill_proposals (skill_name, status, created_at DESC)
  `;

  // A row each time what a thread's turn worked with changes.
  yield* sql`
    CREATE TABLE thread_skills (
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      given_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, sequence)
    )
  `;
});
