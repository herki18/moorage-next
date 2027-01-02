import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as CopyHttp from "../copies/copyHttp.ts";
import * as CopySender from "../copies/CopySender.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillsDatabase from "../skills/SkillsDatabase.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import * as WorkDatabase from "../work/WorkDatabase.ts";
import * as WorkStore from "../work/WorkStore.ts";
import * as MainServerChoice from "./MainServerChoice.ts";
import { layerChoiceIn } from "./MainServerChoice.testkit.ts";
import { makeMainServerRpcHandlers } from "./mainServerRpc.ts";

const KIND = "instructions";

const layerStores = Layer.mergeAll(
  WorkStore.layer.pipe(Layer.provide(WorkDatabase.layerMemory)),
  SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layerMemory)),
).pipe(
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "moorage-two-mains-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
);

/** A whole server as far as its lists go: it takes copies, sends them, and is linked both ways. */
const start = Effect.fnUntraced(function* (
  name: string,
  { lists = [] as ReadonlyArray<string>, main = true } = {},
) {
  const descriptor = (here: boolean) =>
    descriptorOf(name.toLowerCase(), name, {
      moorageMainServerChoice: true,
      moorageMainServer: true,
      ...(here ? { moorageProducts: true as const, moorageCopies: [] } : { moorageCopies: [KIND] }),
    });
  const own = yield* Layer.build(
    Layer.merge(layerStores, layerChoiceIn(main, descriptor(true).environmentId)).pipe(
      Layer.provideMerge(MoorageDatabase.layerMemory),
      Layer.fresh,
    ),
  );
  const choice = Context.get(own, MainServerChoice.MainServerChoice);
  const products = Context.get(own, ProductStore.ProductStore);
  for (const list of lists) yield* products.addProduct({ name: list });

  const received = yield* Deferred.make<ReceivedCopies.ReceivedCopies["Service"]>();
  const peer = yield* servePeer(
    descriptor(main),
    Layer.empty,
    CopyHttp.layer.pipe(
      Layer.provideMerge(
        Layer.effectDiscard(
          Effect.flatMap(ReceivedCopies.ReceivedCopies, (copies) =>
            Deferred.succeed(received, copies),
          ),
        ).pipe(Layer.provideMerge(ReceivedCopies.layer)),
      ),
      Layer.provide(Layer.succeedContext(own)),
    ),
  ).pipe(
    Effect.provideContext(own),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor(true).environmentId),
      getDescriptor: Effect.succeed(descriptor(true)),
    }),
    Effect.provideContext(yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest))),
  );
  const copies = yield* Deferred.await(received);
  const linking = yield* Layer.build(layerLinkingEnvironment(descriptor(main)));
  const links = Context.get(linking, PeerLinks.PeerLinks);
  const services = Context.merge(own, linking);
  const { sender, sendDue } = yield* CopySender.make([
    {
      kind: KIND,
      changes: Stream.empty,
      body: Effect.succeed({ body: JSON.stringify({ [name.toLowerCase()]: [] }), blobs: [] }),
      blob: () => Effect.succeed(null),
    },
  ]).pipe(
    // A link made here sends at once; these tests say when.
    Effect.provideService(PeerLinks.PeerLinks, { ...links, changes: Stream.empty }),
    Effect.provideContext(services),
    Effect.provide(FetchHttpClient.layer),
  );
  const rpc = yield* makeMainServerRpcHandlers.pipe(Effect.provideContext(services));
  /** Its descriptor says what it is now, as the real one does. */
  const say = Effect.flatMap(choice.current, ({ here }) =>
    Ref.set(peer.descriptor, descriptor(here)),
  );
  return {
    name,
    choice,
    peer,
    say,
    link: (to: { readonly peer: typeof peer }) => linkTo(links, to.peer, "full-access"),
    unlink: (to: { readonly peer: typeof peer }) =>
      Effect.flatMap(Ref.get(to.peer.descriptor), ({ environmentId }) =>
        links.unlink(environmentId),
      ),
    expireLinks: Context.get(
      linking,
      SqlClient.SqlClient,
    )`UPDATE peer_environment_links SET expires_at = linked_at`,
    send: sendDue,
    sent: Effect.map(sender.sent, ({ computers }) => computers[0]?.copies[0]?.problem ?? null),
    copy: Effect.map(copies.read(KIND), (copy) => copy?.body ?? null),
    asks: Effect.map(choice.current, ({ here, main: other }) =>
      here ? name : (other?.label ?? null),
    ),
    others: Effect.map(choice.others, (all) =>
      all.map(({ label, has }) => [label, has?.products ?? null]),
    ),
    lists: Effect.map(products.list, (all) => all.products.map((product) => product.name)),
    choose: (to: { readonly peer: typeof peer }) =>
      Effect.flatMap(Ref.get(to.peer.descriptor), ({ environmentId }) =>
        rpc[WS_METHODS.moorageMainServerChoose]({ environmentId }),
      ),
    listsId: products.mainServerId,
  };
});

const run = <A, E>(test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof start>>>) =>
  Effect.scoped(test);

it.effect("a new server joins the main one, whichever of them has the link", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer"] });
      const box = yield* start("Box");
      yield* studio.link(box);
      yield* studio.send;
      assert.deepEqual([yield* studio.asks, yield* box.asks], ["Studio", "Studio"]);
      assert.strictEqual(yield* box.copy, `{"studio":[]}`);

      // It only has a link of its own, and hears it in the answer to what it sends itself.
      const van = yield* start("Van");
      yield* van.link(studio);
      yield* van.send;
      assert.deepEqual([yield* studio.asks, yield* van.asks], ["Studio", "Studio"]);
    }),
  ),
);

it.effect("one that joined over its own link is left alone once a person removes that link", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer"] });
      const van = yield* start("Van");
      yield* van.link(studio);
      yield* van.send;
      assert.strictEqual(yield* van.asks, "Studio");
      // An expired one can be renewed, and until then its agents are told whom to link again.
      yield* van.expireLinks;
      yield* van.send;
      assert.strictEqual(yield* van.asks, "Studio");

      yield* van.unlink(studio);
      yield* van.send;
      const { here, main, leftAlone } = yield* van.choice.current;
      assert.deepEqual([here, main, leftAlone], [false, null, true]);
    }),
  ),
);

it.effect("nobody takes the job from a server with lists by what it answers", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer"] });
      // It may do nothing on Studio, and says that it was chosen over Studio's lists.
      const box = yield* start("Box", { lists: ["Lantern"] });
      yield* box.choice.take({ id: yield* box.listsId, over: [yield* studio.listsId] });
      yield* studio.link(box);
      yield* studio.send;
      assert.strictEqual(yield* studio.asks, "Studio");
      assert.deepEqual(yield* studio.others, [["Box", 1]]);

      // Nor does a third server that it only asks.
      const phone = yield* start("Phone", { main: false });
      yield* phone.choice.follow({
        id: yield* studio.listsId,
        environmentId: descriptorOf("elsewhere", "Elsewhere").environmentId,
        label: "Elsewhere",
        chosenAt: 5,
        over: [],
        sessionId: "",
      });
      yield* studio.link(phone);
      yield* studio.send;
      assert.strictEqual(yield* studio.asks, "Studio");
      assert.sameDeepMembers(
        [...(yield* studio.others)],
        [
          ["Box", 1],
          ["Elsewhere", null],
        ],
      );

      // The person says it, or Box gets full access here and says it itself.
      yield* box.link(studio);
      yield* box.send;
      assert.strictEqual(yield* studio.asks, "Box");
      assert.deepEqual(yield* studio.lists, ["Wayfarer"]);
    }),
  ),
);

it.effect("one that was off hears of the move at once when it is back", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer"] });
      const box = yield* start("Box", { lists: ["Lantern"] });
      yield* studio.link(box);
      yield* box.link(studio);
      yield* box.choice.take({ id: yield* box.listsId, over: [yield* studio.listsId] });
      yield* Ref.set(studio.peer.descriptor, descriptorOf("other", "Other"));
      yield* box.send;
      assert.strictEqual(yield* studio.asks, "Studio");

      yield* studio.say;
      const gaveWay = yield* studio.choice.changes.pipe(
        Stream.mapEffect(() => studio.asks),
        Stream.filter((asks) => asks === "Box"),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      // Its own request is what Box answers with one of its own.
      yield* studio.send;
      yield* Fiber.join(gaveWay);
      assert.strictEqual(yield* studio.asks, "Box");
    }),
  ),
);

it.effect("two new servers agree on one", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio");
      const box = yield* start("Box");
      yield* studio.link(box);
      yield* box.link(studio);
      yield* studio.send;
      yield* box.say;
      yield* studio.say;
      yield* box.send;
      const asks = yield* studio.asks;
      assert.isNotNull(asks);
      assert.strictEqual(yield* box.asks, asks);
    }),
  ),
);

it.effect("asks between two lists, keeps both, and every server follows the answer", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer", "Almanac"] });
      const box = yield* start("Box", { lists: ["Lantern"] });
      // A computer that had asked Box.
      const phone = yield* start("Phone", { main: false });
      yield* box.link(phone);
      yield* box.send;
      assert.strictEqual(yield* phone.asks, "Box");

      yield* studio.link(box);
      yield* studio.link(phone);
      yield* studio.send;
      assert.deepEqual([yield* studio.asks, yield* box.asks], ["Studio", "Box"]);
      assert.strictEqual(yield* phone.asks, "Box");
      assert.deepEqual(yield* studio.others, [["Box", 1]]);
      assert.deepEqual(yield* box.others, [["Studio", 2]]);
      assert.deepEqual(yield* studio.sent, { reason: "keeps-its-own" });

      // Said on the one that gives way.
      yield* box.choose(studio);
      yield* box.say;
      yield* TestClock.adjust("15 minutes");
      yield* studio.send;
      assert.strictEqual(yield* box.copy, `{"studio":[]}`);
      assert.deepEqual(yield* studio.others, []);
      yield* TestClock.adjust("15 minutes");
      yield* studio.send;
      assert.strictEqual(yield* phone.asks, "Studio");
      assert.deepEqual(yield* box.lists, ["Lantern"]);

      // And back, said on the one that takes over, which the others hear of from it.
      yield* TestClock.adjust("1 second");
      yield* box.choose(box);
      yield* box.say;
      yield* box.link(studio);
      yield* box.send;
      assert.deepEqual([yield* studio.asks, yield* box.asks], ["Box", "Box"]);
      assert.strictEqual(yield* phone.asks, "Box");
      assert.sameMembers([...(yield* studio.lists)], ["Wayfarer", "Almanac"]);
    }),
  ),
);

it.effect("the old server can be chosen again, and the new one gives way when it comes back", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer"] });
      const phone = yield* start("Phone", { main: false });
      // The same lists, as after a move, and then it is lost.
      const box = yield* start("Box", { lists: ["Wayfarer"] });
      const id = yield* studio.listsId;
      yield* TestClock.setTime(10_000);
      yield* box.choice.take({ id });
      const { chosenAt, over } = yield* box.choice.current;
      const moved = {
        id,
        environmentId: descriptorOf("box", "Box").environmentId,
        label: "Box",
        chosenAt,
        over,
        sessionId: "",
      };
      yield* studio.choice.follow(moved, id);
      yield* phone.choice.follow(moved);
      assert.deepEqual([yield* studio.asks, yield* phone.asks], ["Box", "Box"]);

      // Even by a clock that is behind the one of the lost server.
      yield* TestClock.setTime(5_000);
      yield* studio.choose(studio);
      yield* studio.say;
      yield* studio.link(phone);
      yield* studio.send;
      assert.deepEqual([yield* studio.asks, yield* phone.asks], ["Studio", "Studio"]);

      // Back after all, it still takes itself for the main one, until it hears from either of them.
      assert.strictEqual(yield* box.asks, "Box");
      assert.isFalse(yield* studio.choice.follow(moved, id));
      assert.isFalse(yield* phone.choice.follow(moved));
      const again = yield* studio.choice.current;
      assert.isAbove(again.chosenAt, chosenAt);
      const { environmentId } = descriptorOf("studio", "Studio");
      yield* box.choice.follow(
        { ...moved, environmentId, label: "Studio", chosenAt: again.chosenAt, over: again.over },
        id,
      );
      assert.strictEqual(yield* box.asks, "Studio");
    }),
  ),
);

it.effect("one that was off while the job moved asks when only a third one tells it", () =>
  run(
    Effect.gen(function* () {
      const studio = yield* start("Studio", { lists: ["Wayfarer"] });
      const phone = yield* start("Phone", { main: false });
      yield* studio.link(phone);
      yield* studio.send;
      assert.strictEqual(yield* phone.asks, "Studio");

      // The lists are on Box now. Studio was off and is not linked with it.
      const moved = {
        id: yield* studio.listsId,
        environmentId: descriptorOf("box", "Box").environmentId,
        label: "Box",
        chosenAt: 5,
        over: [],
        sessionId: "",
      };
      yield* phone.choice.follow(moved);
      yield* TestClock.adjust("15 minutes");
      yield* studio.send;
      assert.deepEqual([yield* studio.asks, yield* phone.asks], ["Studio", "Box"]);
      assert.deepEqual(yield* studio.others, [["Box", null]]);
      yield* studio.choose({
        peer: { ...studio.peer, descriptor: yield* Ref.make(descriptorOf("box", "Box")) },
      });
      assert.strictEqual(yield* studio.asks, "Box");
    }),
  ),
);
