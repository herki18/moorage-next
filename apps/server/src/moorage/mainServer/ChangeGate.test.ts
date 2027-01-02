import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as McpServerStore from "../mcpServers/McpServerStore.ts";
import * as InstructionStore from "../products/InstructionStore.ts";
import * as ProductsLayer from "../products/layer.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillsDatabase from "../skills/SkillsDatabase.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import * as WorkLayer from "../work/layer.ts";
import * as WorkStore from "../work/WorkStore.ts";
import * as ChangeGate from "./ChangeGate.ts";

const SKILL = "---\nname: smoke\ndescription: How to smoke test\n---\n\nAsk first.\n";
const PERSON = { type: "person", name: null } as const;

/** The layers leave out what did not open, and so promise none of it. */
const opened = <I, S>(service: Context.Service<I, S>) =>
  Effect.serviceOption(service).pipe(Effect.flatMap(Effect.fromOption), Effect.orDie);

/** Why it was refused; null once it is saved. */
const refusal = <A, E extends { readonly message: string }>(change: Effect.Effect<A, E>) =>
  change.pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(error.message)),
  );

/** Put together as the server does it, so that a store with a gate of its own shows. */
const layerStores = Layer.merge(
  WorkLayer.layer,
  SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layerMemory)),
).pipe(
  Layer.provideMerge(ProductsLayer.layer),
  Layer.provide(
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_MOORAGE_PRODUCTS: "true" } })),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "moorage-gate-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
);

it.effect("refuses a change to every store while the lists move, and takes it afterwards", () =>
  Effect.gen(function* () {
    const gate = yield* opened(ChangeGate.ChangeGate);
    const products = yield* opened(ProductStore.ProductStore);
    const instructions = yield* opened(InstructionStore.InstructionStore);
    const servers = yield* opened(McpServerStore.McpServerStore);
    const skills = yield* opened(SkillStore.SkillStore);
    const work = yield* opened(WorkStore.WorkStore);
    const { slug } = yield* products.addProduct({ name: "Wayfarer" });
    yield* products.addProject({ product: slug, repository: "github.com/example/wayfarer-app" });
    const owner = { kind: "product", slug } as const;

    const changes: ReadonlyArray<Effect.Effect<string | null>> = [
      refusal(products.addProduct({ name: "Harbour" })),
      refusal(instructions.save({ owner, text: "Ask first.", expectedVersion: 0 }, PERSON)),
      refusal(
        servers.save(
          {
            owner,
            name: "docs",
            expectedRevision: 0,
            transport: { type: "http", url: "https://docs.example.com/mcp", headers: [] },
          },
          PERSON,
        ),
      ),
      refusal(
        skills.create(
          {
            name: "smoke",
            scope: { kind: "shared" },
            files: [{ path: "SKILL.md", text: SKILL, executable: false }],
          },
          PERSON,
        ),
      ),
      refusal(
        work.create(
          { project: "wayfarer-app", kind: "story", title: "Trips can be shared" },
          PERSON,
        ),
      ),
    ];
    yield* gate.whilePaused(
      "Laptop",
      Effect.gen(function* () {
        for (const change of changes) {
          assert.match((yield* change) ?? "saved", /being moved to Laptop.*Nothing was saved/);
        }
        assert.strictEqual((yield* products.list).products.length, 1);
        assert.deepStrictEqual((yield* work.list).items, []);
      }),
    );
    for (const change of changes) assert.isNull(yield* change);
  }).pipe(Effect.provide(layerStores)),
);

const withGate = <A, E>(test: (gate: ChangeGate.ChangeGate["Service"]) => Effect.Effect<A, E>) =>
  Effect.flatMap(ChangeGate.ChangeGate, test).pipe(Effect.provide(ChangeGate.layer));
const isOpen = (gate: ChangeGate.ChangeGate["Service"]) =>
  gate
    .change(Effect.succeed(true))
    .pipe(Effect.catchTags({ ChangesPausedError: () => Effect.succeed(false) }));

it.effect("lets a running change end before the move begins, with all that belongs to it", () =>
  withGate((gate) =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const begun = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      const change = yield* gate
        .change(
          Effect.gen(function* () {
            yield* Deferred.succeed(begun, undefined);
            yield* Deferred.await(goOn);
            yield* gate.change(Effect.sync(() => order.push("the change's second half")));
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(begun);
      const move = yield* gate
        .whilePaused(
          "Laptop",
          Effect.sync(() => order.push("the move")),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isFalse(yield* isOpen(gate));
      const second = yield* gate.whilePaused("Studio", Effect.void).pipe(Effect.flip);
      assert.strictEqual(second.reason, "already-moving");
      yield* Deferred.succeed(goOn, undefined);
      yield* Fiber.join(change);
      yield* Fiber.join(move);
      assert.deepStrictEqual(order, ["the change's second half", "the move"]);
      assert.isTrue(yield* isOpen(gate));
    }),
  ),
);

it.effect("takes changes again by itself, however the move ends", () =>
  withGate((gate) =>
    Effect.gen(function* () {
      yield* gate.whilePaused("Laptop", Effect.fail("no link")).pipe(Effect.flip);
      assert.isTrue(yield* isOpen(gate));
      yield* gate.whilePaused("Laptop", Effect.die("a fault")).pipe(Effect.exit);
      assert.isTrue(yield* isOpen(gate));

      const stopped = yield* gate
        .whilePaused("Laptop", Effect.never)
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isFalse(yield* isOpen(gate));
      yield* Fiber.interrupt(stopped);
      assert.isTrue(yield* isOpen(gate));

      const hanging = yield* gate
        .whilePaused("Laptop", Effect.never)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual((yield* Fiber.join(hanging)).reason, "too-slow");
      assert.isTrue(yield* isOpen(gate));

      // A change that hangs stops the move, and not the other way round.
      const held = yield* gate
        .change(Effect.never)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const waiting = yield* gate
        .whilePaused("Laptop", Effect.die("began beside a change"))
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(waiting)).reason, "changes-running");
      assert.isTrue(yield* isOpen(gate));
      yield* Fiber.interrupt(held);
    }),
  ),
);

it.effect("keeps changes waiting until a step that can't be stopped has ended", () =>
  withGate((gate) =>
    Effect.gen(function* () {
      const saved = yield* Deferred.make<void>();
      const move = yield* gate
        .whilePaused("Laptop", Effect.uninterruptible(Deferred.await(saved)))
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("6 minutes");
      assert.isFalse(yield* isOpen(gate));
      yield* Deferred.succeed(saved, undefined);
      assert.strictEqual((yield* Fiber.join(move)).reason, "too-slow");
      assert.isTrue(yield* isOpen(gate));
    }),
  ),
);
