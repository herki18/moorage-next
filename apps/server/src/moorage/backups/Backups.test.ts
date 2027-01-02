// oxlint-disable effecttsgo/node-builtin-import -- looks at and damages files as they lie on a disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MOORAGE_BACKUPS_ROUTE } from "@t3tools/contracts/moorageBackups";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../../config.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import { MainServerChoice } from "../mainServer/MainServerChoice.ts";
import { layerChoice } from "../mainServer/MainServerChoice.testkit.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { fill, modeOf, rowsIn, setsOn, startLists, stateDirOf } from "./backups.testkit.ts";
import * as BackupHttp from "./backupHttp.ts";
import * as Backups from "./Backups.ts";
import * as BackupSets from "./BackupSets.ts";
import * as ReceivedBackups from "./ReceivedBackups.ts";

const studio = descriptorOf("environment-studio", "Studio", { moorageProducts: true });
const away = descriptorOf("environment-other", "Other");

const layerSetsOn = (baseDir: string) =>
  BackupSets.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );

/** A computer that takes backups, on a real socket and a disk of its own. */
const serve = Effect.fn(function* (
  name: string,
  home: string,
  disk?: {
    readonly platform: NodeJS.Platform;
    readonly rename: (fs: FileSystem.FileSystem) => FileSystem.FileSystem["rename"];
  },
) {
  const baseDir = NodePath.join(home, name);
  const descriptor = descriptorOf(`environment-${name}`, name, { moorageBackups: true });
  // One of its own, so that several run in one test.
  const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const peer = yield* servePeer(
    descriptor,
    Layer.empty,
    BackupHttp.layer.pipe(
      Layer.provide(
        disk === undefined
          ? ReceivedBackups.layer
          : ReceivedBackups.layer.pipe(
              Layer.provide(
                Layer.effect(
                  FileSystem.FileSystem,
                  Effect.map(FileSystem.FileSystem, (fs) => ({ ...fs, rename: disk.rename(fs) })),
                ),
              ),
            ),
      ),
      HttpRouter.provideRequest(
        disk === undefined ? Layer.empty : Layer.succeed(HostProcess.Platform, disk.platform),
      ),
      Layer.provide(layerSetsOn(baseDir)),
    ),
  ).pipe(Effect.provide(server));
  const received = NodePath.join(stateDirOf(baseDir), "moorage/backups-received");
  const list = (folder: string) => (NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder) : []);
  return {
    ...peer,
    received,
    back: Ref.set(peer.descriptor, descriptor),
    off: Ref.set(peer.descriptor, away),
    /** The finished and the unfinished ones here. */
    folders: () => list(received).flatMap((main) => list(NodePath.join(received, main))),
  };
});

/** The main server with filled lists, and how its connection to the others fares. */
const start = Effect.fn(function* (home: string) {
  const baseDir = NodePath.join(home, "studio");
  yield* Effect.scoped(Effect.flatMap(startLists(baseDir), fill));
  const linking = yield* Layer.build(layerLinkingEnvironment(studio));
  const pieces: Array<string> = [];
  const wire: { cutAt: string | undefined; spoil: boolean } = { cutAt: undefined, spoil: false };
  const layerWire = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.transform(client, (response, request) => {
        const piece = request.url.split(`${MOORAGE_BACKUPS_ROUTE}/`)[1]?.split("/").slice(2);
        if (piece === undefined) return response;
        pieces.push(piece.join(" "));
        return piece.join(" ") === wire.cutAt
          ? Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, cause: "cut off" }),
              }),
            )
          : response;
      }).pipe(
        HttpClient.mapRequest((request) =>
          wire.spoil && request.body._tag === "Uint8Array" && request.url.endsWith("/0")
            ? HttpClientRequest.bodyUint8Array(request, request.body.body.toReversed())
            : request,
        ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
  const services = yield* Layer.build(
    Layer.mergeAll(
      layerWire,
      Layer.succeedContext(linking),
      layerChoice(true),
      ProductStore.layer.pipe(
        Layer.provide(ProductsDatabase.layer),
        Layer.provideMerge(layerSetsOn(baseDir)),
      ),
    ),
  );
  const { backups, look } = yield* Backups.make.pipe(Effect.provide(services));
  const own = NodePath.join(stateDirOf(baseDir), "moorage/backups");
  return {
    stateDir: stateDirOf(baseDir),
    links: Context.get(linking, PeerLinks.PeerLinks),
    look,
    status: backups.status,
    choice: Context.get(services, MainServerChoice),
    wire,
    /** The pieces sent since the last look. */
    pieces: () => pieces.splice(0),
    folders: () => NodeFS.readdirSync(own).filter((name) => /^\d/.test(name)),
  };
});

const run = <A, E>(
  test: (home: string) => Effect.Effect<A, E, Effect.Services<ReturnType<typeof serve>>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* test(yield* fs.makeTempDirectoryScoped({ prefix: "moorage-backups-" }));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("gives a linked computer that was off the newest backup once it is back", () =>
  run((home) =>
    Effect.gen(function* () {
      const a = yield* start(home);
      assert.deepEqual(yield* a.status, {
        newest: null,
        kept: 0,
        problem: null,
        elsewhere: null,
      });
      yield* a.look;
      assert.deepInclude(yield* a.status, { kept: 1, problem: null, elsewhere: null });

      const laptop = yield* serve("laptop", home);
      yield* linkTo(a.links, laptop, "full-access");
      yield* a.look;
      const first = a.folders();
      assert.deepEqual(laptop.folders(), first);
      const { elsewhere, newest } = yield* a.status;
      assert.deepEqual(elsewhere?.newest?.takenAt, newest?.takenAt);
      assert.deepInclude(elsewhere, { label: "laptop", problem: null });
      const there = elsewhere!.newest!.folder;
      assert.isTrue(there.startsWith(laptop.received));
      for (const file of NodeFS.readdirSync(there))
        assert.strictEqual(modeOf(NodePath.join(there, file)), 0o600, file);
      a.pieces();
      yield* a.look;
      assert.deepEqual(a.pieces(), []);

      yield* laptop.off;
      yield* TestClock.adjust("1 day");
      yield* a.look;
      assert.deepEqual(laptop.folders(), first);
      assert.deepInclude((yield* a.status).elsewhere, {
        newest: elsewhere!.newest,
        problem: "unreachable",
      });
      yield* laptop.back;
      yield* TestClock.adjust("5 minutes");
      yield* a.look;
      assert.deepEqual(laptop.folders().toSorted(), a.folders().toSorted());
      assert.deepInclude((yield* a.status).elsewhere, { problem: null });

      // What it holds is all that is needed to put the lists on another server.
      const fresh = NodePath.join(home, "fresh");
      NodeFS.mkdirSync(stateDirOf(fresh), { recursive: true });
      yield* (yield* setsOn(fresh)).restore((yield* a.status).elsewhere!.newest!.folder, {
        replace: false,
      });
      assert.deepEqual(rowsIn(stateDirOf(fresh)), rowsIn(a.stateDir));

      for (let day = 0; day < 15; day++) {
        yield* TestClock.adjust("1 day");
        yield* a.look;
      }
      assert.lengthOf(a.folders(), 14);
      assert.deepEqual(laptop.folders().toSorted(), a.folders().toSorted());

      // Ending the link takes nothing away there.
      yield* a.links.unlink(laptop.descriptor.pipe(Ref.getUnsafe).environmentId);
      yield* TestClock.adjust("1 day");
      yield* a.look;
      assert.lengthOf(laptop.folders(), 14);
      assert.deepInclude((yield* a.status).elsewhere, { problem: "link-ended" });
    }),
  ),
);

it.effect(
  "makes and sends backups only while it is the main server, and only of its own lists",
  () =>
    run((home) =>
      Effect.gen(function* () {
        const a = yield* start(home);
        const laptop = yield* serve("laptop", home);
        yield* linkTo(a.links, laptop, "full-access");
        const join = (chosenAt: number) =>
          a.choice.follow(
            {
              id: "others",
              environmentId: away.environmentId,
              label: "Other",
              chosenAt,
              over: [],
              sessionId: "",
            },
            "own",
          );
        yield* join(0);
        yield* a.look;
        assert.isFalse(NodeFS.existsSync(laptop.received));
        assert.deepInclude(yield* a.status, { kept: 0, newest: null });

        // The main one from now on, without a start in between.
        yield* a.choice.take({ id: "own" });
        yield* a.look;
        assert.lengthOf(a.folders(), 1);
        assert.deepEqual(laptop.folders(), a.folders());

        // And no longer, a day later.
        yield* join(1);
        yield* TestClock.adjust("1 day");
        yield* a.look;
        assert.lengthOf(a.folders(), 1);

        // Other lists are here now, as after a move, and the newest backup is not of them.
        yield* a.choice.take({ id: "moved" });
        yield* a.look;
        assert.lengthOf(a.folders(), 2);
        const database = new NodeSqlite.DatabaseSync(
          NodePath.join(a.stateDir, "moorage-products.sqlite"),
        );
        database.prepare("UPDATE products_state SET main_server_id = ?").run("b".repeat(32));
        database.close();
        assert.deepInclude(yield* a.status, { kept: 0, newest: null });
        yield* a.look;
        assert.lengthOf(a.folders(), 3);
        assert.deepInclude(yield* a.status, { kept: 1 });
      }),
    ),
);

it.effect("goes on where a send was cut off, and never keeps what arrived damaged", () =>
  run((home) =>
    Effect.gen(function* () {
      const a = yield* start(home);
      const laptop = yield* serve("laptop", home);
      yield* linkTo(a.links, laptop, "full-access");
      const database = new NodeSqlite.DatabaseSync(
        NodePath.join(a.stateDir, "moorage-work.sqlite"),
      );
      database
        .prepare(
          "INSERT INTO work_merged_commits (commit_sha, reference, by_json, at) VALUES (?, 'example', '{}', 0)",
        )
        .run(NodeCrypto.randomBytes(5_000_000).toString("base64"));
      database.close();

      const second = `moorage-work.sqlite ${4 * 1024 * 1024}`;
      a.wire.cutAt = second;
      yield* a.look;
      assert.deepEqual(a.pieces(), ["moorage-work.sqlite 0", second]);
      assert.deepInclude((yield* a.status).elsewhere, { newest: null, problem: "unreachable" });
      assert.match(laptop.folders().join(), /^\.arriving-[^,]+$/);

      a.wire.cutAt = undefined;
      yield* a.look;
      const rest = a.pieces();
      assert.strictEqual(rest[0], second);
      assert.notInclude(rest, "moorage-work.sqlite 0");
      assert.deepEqual(laptop.folders(), a.folders());

      yield* TestClock.adjust("1 day");
      a.wire.spoil = true;
      yield* a.look;
      assert.deepInclude((yield* a.status).elsewhere, { problem: "failed" });
      assert.lengthOf(laptop.folders(), 1);
      a.wire.spoil = false;
      yield* TestClock.adjust("1 hour");
      yield* a.look;
      assert.deepEqual(laptop.folders().toSorted(), a.folders().toSorted());
    }),
  ),
);

it.effect(
  "sends only to a computer linked with full access that can take it, and stays with it",
  () =>
    run((home) =>
      Effect.gen(function* () {
        const a = yield* start(home);
        const narrow = yield* serve("a-narrow", home);
        yield* linkTo(a.links, narrow, "auto");
        yield* a.look;
        assert.isNull((yield* a.status).elsewhere);

        const old = yield* serve("b-old", home);
        yield* Ref.set(old.descriptor, descriptorOf("environment-b-old", "b-old"));
        yield* linkTo(a.links, old, "full-access");
        yield* a.look;
        assert.deepInclude((yield* a.status).elsewhere, { label: "b-old", problem: "older" });

        const laptop = yield* serve("laptop", home);
        yield* linkTo(a.links, laptop, "full-access");
        yield* a.look;
        assert.deepInclude((yield* a.status).elsewhere, { label: "laptop", problem: null });
        // It is first by name now, but the backups are on the other.
        yield* old.back;
        yield* laptop.off;
        yield* TestClock.adjust("1 day");
        yield* a.look;
        assert.deepEqual([...narrow.folders(), ...old.folders()], []);
        // Until that one is no longer linked.
        yield* a.links.unlink(descriptorOf("environment-laptop", "laptop").environmentId);
        yield* a.look;
        assert.deepInclude((yield* a.status).elsewhere, { label: "b-old", problem: null });
        assert.lengthOf(old.folders(), 1);
      }),
    ),
);

it.effect("moves to another computer once the one with the backups has stayed away", () =>
  run((home) =>
    Effect.gen(function* () {
      const a = yield* start(home);
      const laptop = yield* serve("laptop", home);
      yield* linkTo(a.links, laptop, "full-access");
      yield* a.look;
      const nextDay = TestClock.adjust("1 day").pipe(Effect.andThen(a.look));
      const elsewhere = Effect.map(a.status, (status) => status.elsewhere);
      const first = yield* elsewhere;

      // With no other computer it stays as it is, and says so.
      yield* laptop.off;
      for (let day = 0; day < 4; day++) yield* nextDay;
      assert.deepEqual(yield* elsewhere, { ...first!, problem: "unreachable" });
      yield* laptop.back;
      yield* a.look;
      assert.deepInclude(yield* elsewhere, { label: "laptop", problem: null });

      const spare = yield* serve("a-spare", home);
      yield* linkTo(a.links, spare, "full-access");
      // Off for a weekend.
      yield* laptop.off;
      yield* nextDay;
      yield* nextDay;
      assert.deepEqual(spare.folders(), []);
      assert.deepInclude(yield* elsewhere, { label: "laptop", problem: "unreachable" });
      yield* laptop.back;
      yield* a.look;
      assert.deepInclude(yield* elsewhere, { label: "laptop", problem: null });
      assert.deepEqual(spare.folders(), []);

      yield* laptop.off;
      yield* nextDay;
      yield* nextDay;
      assert.deepEqual(spare.folders(), []);
      yield* nextDay;
      const newest = () => a.folders().toSorted().at(-1);
      assert.include(spare.folders(), newest());
      assert.deepInclude(yield* elsewhere, { label: "a-spare", problem: null });
      // And it stays there when the first one is back.
      yield* laptop.back;
      const before = laptop.folders();
      yield* nextDay;
      assert.deepEqual(laptop.folders(), before);
      assert.include(spare.folders(), newest());
    }),
  ),
);

it.effect("keeps a backup on Windows although a virus scanner still has its files open", () =>
  run((home) =>
    Effect.gen(function* () {
      const a = yield* start(home);
      const tries = yield* Queue.unbounded<void>();
      let scanning = 2;
      const laptop = yield* serve("laptop", home, {
        platform: "win32",
        rename: (fs) => (from, to) =>
          from.includes(".arriving-") && !from.includes("t3-write-")
            ? Queue.offer(tries, undefined).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    scanning-- > 0
                      ? Effect.fail(
                          PlatformError.systemError({
                            _tag: "PermissionDenied",
                            module: "FileSystem",
                            method: "rename",
                            cause: Object.assign(new Error("in use"), { code: "EPERM" }),
                          }),
                        )
                      : fs.rename(from, to),
                  ),
                ),
              )
            : fs.rename(from, to),
      });
      yield* linkTo(a.links, laptop, "full-access");
      const looking = yield* a.look.pipe(Effect.forkScoped);
      for (let wait = 0; wait < 2; wait++) {
        yield* Queue.take(tries);
        yield* TestClock.adjust("100 millis");
      }
      yield* Fiber.join(looking);
      assert.deepInclude((yield* a.status).elsewhere, { label: "laptop", problem: null });
      assert.deepEqual(laptop.folders(), a.folders());
    }),
  ),
);

it.effect("says when no backup could be made, and keeps those from before", () =>
  run((home) =>
    Effect.gen(function* () {
      const a = yield* start(home);
      yield* a.look;
      const before = yield* a.status;
      NodeFS.writeFileSync(NodePath.join(a.stateDir, "moorage-work.sqlite"), "gone wrong");
      yield* TestClock.adjust("1 day");
      yield* a.look;
      assert.deepEqual(yield* a.status, { ...before, problem: "damaged" });
    }),
  ),
);

it.effect("takes a backup from no one but a link with full access, and only where it belongs", () =>
  run((home) =>
    Effect.gen(function* () {
      const laptop = yield* serve("laptop", home);
      const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      const post = (token: string, route: string) =>
        http
          .execute(
            HttpClientRequest.post(`${laptop.url}${MOORAGE_BACKUPS_ROUTE}${route}`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
              HttpClientRequest.bodyText("{}", "application/json"),
            ),
          )
          .pipe(Effect.map(({ status }) => status));
      const session = (access: "auto" | "full-access", peerLink: boolean) =>
        laptop.auth
          .issueMcpClientSession({ label: "Link", access, peerLink, client: { deviceType: "bot" } })
          .pipe(Effect.map(({ token }) => token));
      const main = "0".repeat(32);
      const piece = `/${main}/2027-01-02T03-04-05Z-00000000/moorage-work.sqlite/0`;
      for (const route of ["", piece]) {
        assert.strictEqual(yield* post("nobody", route), 401);
        assert.strictEqual(yield* post(yield* session("full-access", false), route), 403);
        assert.strictEqual(yield* post(yield* session("auto", true), route), 403);
      }
      const link = yield* session("full-access", true);
      assert.strictEqual(yield* post(link, ""), 400);
      assert.strictEqual(yield* post(link, piece), 409);
      for (const route of [
        piece.replace(main, "..%2F.."),
        piece.replace("2027", "..%2F2027"),
        piece.replace("moorage-work.sqlite", "statev2.sqlite"),
      ])
        assert.strictEqual(yield* post(link, route), 400, route);
      assert.isFalse(NodeFS.existsSync(laptop.received));
    }),
  ),
);
