import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageMainServerClaim } from "@t3tools/contracts/moorageMainServer";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { layerPlatform } from "../artifacts/artifacts.testkit.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as MainServerChoice from "./MainServerChoice.ts";
import { settle } from "./settle.ts";

const studio = EnvironmentId.make("studio");
const box = EnvironmentId.make("box");

/** One start of a server, on storage that stays between them. */
const started = <A, E>(
  use: (choice: MainServerChoice.MainServerChoice["Service"]) => Effect.Effect<A, E>,
  keepsListsAtFirst = true,
) =>
  Effect.flatMap(MainServerChoice.MainServerChoice, use).pipe(
    Effect.provide(
      MainServerChoice.layer.pipe(
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(studio),
          }),
        ),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { T3CODE_MOORAGE_PRODUCTS: String(keepsListsAtFirst) },
            }),
          ),
        ),
      ),
      { local: true },
    ),
  );
const sqlOf = <A, E>(
  use: (sql: MoorageDatabase.MoorageDatabase["Service"]["sql"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(MoorageDatabase.MoorageDatabase, ({ sql }) => use(sql)).pipe(
    Effect.provide(MoorageDatabase.layer, { local: true }),
  );
const run = <A, E>(test: Effect.Effect<A, E, Layer.Success<typeof layerPlatform>>) =>
  test.pipe(Effect.provide(layerPlatform));

const other = { id: "box-lists", environmentId: box, label: "Box", over: [], sessionId: "link" };

it.effect("keeps the main server of before the update, and asks the system only once", () =>
  run(
    Effect.gen(function* () {
      // Left over from a time when this server had copies: the guess of then made it the main one.
      yield* sqlOf(
        (sql) => sql`
          INSERT INTO main_server (one, id, environment_id, label, session_id)
          VALUES (1, NULL, 'box', 'Box', 'old')
        `,
      );
      assert.isTrue((yield* started(({ current }) => current)).here);
      assert.isTrue((yield* started(({ current }) => current, false)).here);
    }),
  ),
);

it.effect("keeps asking the main server it had before the update", () =>
  run(
    Effect.gen(function* () {
      yield* sqlOf(
        (sql) => sql`
          INSERT INTO main_server (one, id, environment_id, label, session_id)
          VALUES (1, NULL, 'box', 'Box', 'link')
        `,
      );
      const { here, main } = yield* started(({ current }) => current, false);
      assert.isFalse(here);
      assert.strictEqual(main?.environmentId, box);
    }),
  ),
);

it.effect("stays joined over a restart, also once the link was ended", () =>
  run(
    Effect.gen(function* () {
      yield* started((choice) =>
        Effect.gen(function* () {
          assert.isTrue(yield* choice.follow({ ...other, chosenAt: 0 }, "studio-lists"));
          assert.strictEqual((yield* choice.current).main?.label, "Box");
        }),
      );
      const again = yield* started(({ current }) => current);
      assert.isFalse(again.here);
      assert.strictEqual(again.main?.environmentId, box);
      yield* started(({ linkEnded }) => linkEnded("link"));
      const ended = yield* started(({ current }) => current);
      assert.deepEqual([ended.here, ended.main, ended.leftAlone], [false, null, true]);
    }),
  ),
);

it.effect("follows a newer choice for the same lists and refuses an older one", () =>
  run(
    started((choice) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        yield* choice.take({ id: "lists" });
        assert.strictEqual((yield* choice.current).chosenAt, 1_000);
        // This one was off while the job moved, or that one was.
        const moved = { ...other, id: "lists" };
        assert.isFalse(yield* choice.follow({ ...moved, chosenAt: 999 }, "lists"));
        assert.isTrue((yield* choice.current).here);
        assert.isTrue(yield* choice.follow({ ...moved, chosenAt: 5_000 }, "lists"));
        assert.isFalse((yield* choice.current).here);
        // A clock that is behind does not make a new choice an old one.
        yield* choice.take({ id: "lists" });
        const { here, chosenAt } = yield* choice.current;
        assert.deepEqual([here, chosenAt], [true, 5_001]);
      }),
    ),
  ),
);

it.effect("is no main server when it can't read whether it is", () =>
  run(
    Effect.gen(function* () {
      yield* sqlOf(
        (sql) => sql`INSERT INTO moorage_migrations (migration_id, name) VALUES (99, 'Later')`,
      );
      assert.isFalse((yield* started(({ current }) => current)).here);
    }),
  ),
);

const nothing = { products: 0, workItems: 0, skills: 0, more: 0 };
const claim = (id: string, more: Partial<MoorageMainServerClaim> = {}): MoorageMainServerClaim => ({
  id,
  environmentId: EnvironmentId.make(id),
  label: id,
  chosenAt: 0,
  since: 1,
  over: [],
  has: { ...nothing, workItems: 1 },
  ...more,
});

it("never lets two servers both stay or both join", () => {
  const some = [[], ["a"], ["b"]].flatMap((over) =>
    [nothing, { ...nothing, more: 1 }].flatMap((has) =>
      [0, 5, 9].flatMap((chosenAt) => [1, 2].map((since) => ({ over, has, chosenAt, since }))),
    ),
  );
  const opposite = { stay: "join", join: "stay", ask: "ask" };
  for (const one of some)
    for (const two of some)
      for (const id of ["a", "b"]) {
        const [a, b] = [
          claim("a", one),
          { ...claim(id, two), environmentId: EnvironmentId.make("2") },
        ];
        assert.strictEqual(settle(b, a), opposite[settle(a, b)], JSON.stringify([a, b]));
      }
});

it("lets an empty one join, asks between two lists, and goes by what a person said", () => {
  const empty = { has: nothing };
  assert.strictEqual(settle(claim("new", { ...empty, since: 0 }), claim("old")), "join");
  assert.strictEqual(settle(claim("a"), claim("b")), "ask");
  assert.strictEqual(settle(claim("a"), claim("b", { over: ["a"], chosenAt: 5 })), "join");
  // Chosen back later.
  const back = claim("a", { over: ["b"], chosenAt: 9 });
  assert.strictEqual(settle(back, claim("b", { over: ["a"], chosenAt: 5 })), "stay");
});
