import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as MoorageDatabase from "./MoorageDatabase.ts";
import { layerPlatform } from "./artifacts/artifacts.testkit.ts";

const opened = <A, E>(
  use: (sql: MoorageDatabase.MoorageDatabase["Service"]["sql"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(MoorageDatabase.MoorageDatabase, ({ sql }) => use(sql)).pipe(
    Effect.provide(MoorageDatabase.layer, { local: true }),
  );

it.effect("refuses storage that a newer release changed", () =>
  Effect.gen(function* () {
    yield* opened(
      (sql) => sql`INSERT INTO moorage_migrations (migration_id, name) VALUES (99, 'Later')`,
    );
    const refused = yield* opened((sql) => sql`SELECT 1`).pipe(Effect.flip);
    assert.deepInclude(refused, { _tag: "MoorageDatabaseNewerError", found: 99 });
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("refuses storage whose step has another name under the same number", () =>
  Effect.gen(function* () {
    yield* opened(
      (sql) => sql`UPDATE moorage_migrations SET name = 'SnapFixed' WHERE migration_id = 2`,
    );
    const refused = yield* opened((sql) => sql`SELECT 1`).pipe(Effect.flip);
    assert.deepInclude(refused, {
      _tag: "MoorageDatabaseStepsDifferError",
      step: 2,
      recorded: "SnapFixed",
      expected: "ArtifactSites",
    });
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("takes storage left at step 4 on to the newest step", () =>
  Effect.gen(function* () {
    yield* opened((sql) =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE artifacts DROP COLUMN fixed_at`;
        yield* sql`ALTER TABLE artifacts DROP COLUMN fixed_what`;
        yield* sql`ALTER TABLE artifact_comments DROP COLUMN quote`;
        yield* sql`DROP TABLE artifact_texts`;
        yield* sql`DROP TABLE thread_instructions`;
        yield* sql`DROP TABLE thread_skills`;
        yield* sql`DROP TABLE placed_mcp_servers`;
        yield* sql`DROP TABLE mcp_server_keys`;
        yield* sql`DROP TABLE main_server`;
        yield* sql`DROP TABLE answered_requests`;
        yield* sql`DROP TABLE copies_received`;
        yield* sql`DROP TABLE copy_blobs`;
        yield* sql`DROP TABLE copies_sent`;
        yield* sql`DROP TABLE update_drain_hold`;
        yield* sql`DELETE FROM moorage_migrations WHERE migration_id >= 5`;
      }),
    );
    const steps = yield* opened(
      (sql) =>
        sql<{ readonly step: string }>`
          SELECT migration_id || '_' || name AS step FROM moorage_migrations ORDER BY migration_id
        `,
    );
    assert.deepStrictEqual(
      steps.map(({ step }) => step),
      [
        "1_Artifacts",
        "2_ArtifactSites",
        "3_ArtifactVersionsCommentsShares",
        "4_ArtifactSeriesSpotWidth",
        "5_SnapFixed",
        "6_UpdateDrainHold",
        "7_ThreadInstructions",
        "8_Copies",
        "9_ThreadSkills",
        "10_PlacedMcpServers",
        "11_MainServer",
        "12_CommentQuote",
        "13_ArtifactTexts",
        "14_MainServerChoice",
      ],
    );
    yield* opened((sql) => sql`SELECT fixed_at, fixed_what FROM artifacts`);
  }).pipe(Effect.provide(layerPlatform)),
);

it.effect("knows the main server of a computer that had its copies before", () =>
  Effect.gen(function* () {
    yield* opened((sql) =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE artifact_comments DROP COLUMN quote`;
        yield* sql`DROP TABLE artifact_texts`;
        yield* sql`DROP TABLE main_server`;
        yield* sql`DROP TABLE answered_requests`;
        yield* sql`DELETE FROM moorage_migrations WHERE migration_id >= 11`;
        for (const kind of ["instructions", "skills"])
          yield* sql`
            INSERT INTO copies_received VALUES (${kind}, 'linux', 'Linux', 'link', 'd', '{}', '[]', 1)
          `;
      }),
    );
    assert.deepStrictEqual(yield* opened((sql) => sql`SELECT * FROM main_server`), [
      {
        one: 1,
        id: null,
        environment_id: "linux",
        label: "Linux",
        session_id: "link",
        decided: 0,
        chosen_at: 0,
        over_json: "[]",
        ended: 0,
      },
    ]);
  }).pipe(Effect.provide(layerPlatform)),
);
