import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  MOORAGE_COPIES_ROUTE,
  MOORAGE_COPY_BLOBS_ROUTE,
  MOORAGE_COPY_MAX_BYTES,
  type MoorageCopyRequest,
} from "@t3tools/contracts/moorageCopies";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as MainServerChoice from "../mainServer/MainServerChoice.ts";
import { layerChoice, layerChoiceIn } from "../mainServer/MainServerChoice.testkit.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { copyDigest } from "./copyDigest.ts";
import * as CopyHttp from "./copyHttp.ts";
import * as CopySender from "./CopySender.ts";
import * as ReceivedCopies from "./ReceivedCopies.ts";

const KIND = "instructions";
const linux = descriptorOf("environment-linux", "Linux", {
  moorageProducts: true,
  moorageCopies: [],
});
const laptop = descriptorOf("environment-laptop", "Laptop", { moorageCopies: [KIND] });

/** A computer that takes copies, on a real socket. */
const serve = Effect.fn(function* (descriptor: ReturnType<typeof descriptorOf>) {
  const built = yield* Deferred.make<ReceivedCopies.ReceivedCopies["Service"]>();
  const offers = yield* Ref.make<ReadonlyArray<string>>([]);
  const sessionsFail = yield* Ref.make(false);
  const sessionsExpired = yield* Ref.make(false);
  const policy: { managedPolicy: ManagedPolicySummary | undefined } = { managedPolicy: undefined };
  const layerPolicy = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
      ...settings,
      get managedPolicy() {
        return policy.managedPolicy;
      },
    })),
  );
  /** What the next offer waits for, after its link was let in. */
  let hold: Effect.Effect<void> = Effect.void;
  const layerSessions = Layer.effect(
    SessionStore.SessionStore,
    Effect.map(SessionStore.SessionStore, (sessions) => ({
      ...sessions,
      verifyActive: Effect.fnUntraced(function* (sessionId) {
        if (yield* Ref.get(sessionsFail))
          return yield* new SessionStore.SessionCredentialVerificationError({
            sessionId,
            cause: "disk I/O error",
          });
        if (yield* Ref.get(sessionsExpired)) {
          const observedAt = yield* DateTime.now;
          return yield* new SessionStore.SessionTokenExpiredError({
            sessionId,
            expiresAt: observedAt,
            observedAt,
          });
        }
        return yield* sessions.verifyActive(sessionId);
      }),
    })),
  );
  const storage = yield* Layer.build(
    layerChoiceIn(false, descriptor.environmentId).pipe(
      Layer.provideMerge(MoorageDatabase.layerMemory),
      Layer.fresh,
    ),
  );
  const choice = Context.get(storage, MainServerChoice.MainServerChoice);
  const { sql } = Context.get(storage, MoorageDatabase.MoorageDatabase);
  const layerCopies = Layer.effect(
    ReceivedCopies.ReceivedCopies,
    Effect.gen(function* () {
      const copies = yield* ReceivedCopies.ReceivedCopies;
      yield* Deferred.succeed(built, copies);
      return {
        ...copies,
        offer: (request, sessionId) =>
          Ref.update(offers, (seen) => [
            ...seen,
            request.body === undefined ? "digest" : "body",
          ]).pipe(
            Effect.andThen(Effect.suspend(() => hold)),
            Effect.andThen(copies.offer(request, sessionId)),
          ),
      };
    }),
  ).pipe(
    Layer.provide(ReceivedCopies.layer.pipe(Layer.provide(layerSessions))),
    Layer.provide(Layer.succeedContext(storage)),
  );
  const peer = yield* servePeer(
    descriptor,
    Layer.empty,
    CopyHttp.layer.pipe(Layer.provideMerge(layerCopies), Layer.provide(layerPolicy)),
  ).pipe(
    Effect.provideContext(storage),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    }),
  );
  const copies = yield* Deferred.await(built);
  const changes = yield* Queue.unbounded<void>();
  yield* copies.changes.pipe(
    Stream.runForEach(() => Queue.offer(changes, undefined)),
    Effect.forkScoped,
  );
  return {
    ...peer,
    copies,
    /** The main server it asks. */
    mainServer: Effect.map(choice.current, ({ main }) =>
      main === null ? null : { id: main.id, environmentId: main.environmentId, label: main.label },
    ),
    /** One entry for each copy that changed or ended here. */
    changes,
    sessionsFail,
    sessionsExpired,
    policy,
    holdOffers: (until: Effect.Effect<void>) => {
      hold = until;
    },
    blobs: sql<{ readonly digest: string }>`SELECT digest FROM copy_blobs`.pipe(
      Effect.map((rows) => rows.map(({ digest }) => digest)),
    ),
    held: copies.read(KIND).pipe(Effect.map((copy) => copy?.body ?? null)),
    /** What it was asked since the last look. */
    offers: Ref.getAndSet(offers, []),
  };
});

const serveLaptop = serve(laptop);

/** The server that keeps Products, with one source whose state the test sets. */
const startLinux = Effect.fn(function* (
  first: string,
  descriptor = linux,
  more: ReadonlyArray<CopySender.CopySource> = [],
) {
  const state = { body: first, blobs: new Map<string, Uint8Array>(), broken: false };
  const changed = yield* PubSub.unbounded<void>();
  const linking = yield* layerLinkingEnvironment(descriptor).pipe(Layer.build);
  const services = yield* Layer.build(
    Layer.mergeAll(
      Layer.fresh(MoorageDatabase.layerMemory),
      layerChoice(true, descriptor.environmentId),
      Layer.fresh(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
      Layer.succeedContext(linking),
      FetchHttpClient.layer,
    ),
  );
  const { sender, sendDue } = yield* CopySender.make([
    {
      kind: KIND,
      changes: Stream.fromPubSub(changed),
      body: Effect.suspend(() =>
        state.broken
          ? Effect.fail({ _tag: "Broken" as const })
          : Effect.succeed({ body: state.body, blobs: [...state.blobs.keys()] }),
      ),
      blob: (digest) => Effect.sync(() => state.blobs.get(digest) ?? null),
    },
    ...more,
  ]).pipe(
    // A link made here sends at once; these tests say when.
    Effect.provideService(PeerLinks.PeerLinks, {
      ...Context.get(linking, PeerLinks.PeerLinks),
      changes: Stream.empty,
    }),
    Effect.provide(services),
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    sendDue,
    mainServerId: Context.get(services, ProductStore.ProductStore).mainServerId,
    agentsAsk: Effect.map(sender.sent, ({ computers }) => computers[0]?.agentsAsk),
    state: sender.sent.pipe(Effect.map(({ computers }) => computers[0]?.copies[0])),
    expireLinks: Context.get(
      linking,
      SqlClient.SqlClient,
    )`UPDATE peer_environment_links SET expires_at = linked_at`,
    states: sender.sent.pipe(Effect.map(({ computers }) => computers[0]?.copies ?? [])),
    breakSource: () => {
      state.broken = true;
    },
    /** As a save there: what notices it is the source's `changes`. */
    write: (body: string, blobs: ReadonlyArray<Uint8Array> = []) =>
      Effect.sync(() => {
        state.body = body;
        state.blobs = new Map(blobs.map((bytes) => [copyDigest(bytes), bytes]));
      }).pipe(
        Effect.andThen(PubSub.publish(changed, undefined)),
        Effect.andThen(TestClock.adjust("2 seconds")),
      ),
  };
});

/** Not the test server's own client, which puts its address before every other. */
const fetching = HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));

const run = <A, E>(
  test: Effect.Effect<A, E, Effect.Services<typeof serveLaptop> | HttpClient.HttpClient>,
) =>
  Effect.scoped(test).pipe(
    Effect.provide(
      NodeHttpServer.layerTest.pipe(
        Layer.provideMerge(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_MOORAGE_PRODUCTS: "false" } }),
          ),
        ),
      ),
    ),
  );

it.effect("sends a change by itself, a confirmation without the text, and an end", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      assert.deepEqual(yield* b.offers, ["digest", "body"]);
      assert.strictEqual(yield* b.held, `{"a":[]}`);
      assert.deepInclude(yield* a.state, { current: true, problem: null });
      yield* Queue.take(b.changes);

      yield* a.sendDue;
      assert.deepEqual(yield* b.offers, []);
      yield* TestClock.adjust("15 minutes");
      yield* a.sendDue;
      assert.deepEqual(yield* b.offers, ["digest"]);

      yield* a.write(`{"b":[]}`);
      yield* Queue.take(b.changes);
      assert.strictEqual(yield* b.held, `{"b":[]}`);
      yield* a.write("{}");
      yield* Queue.take(b.changes);
      assert.strictEqual(yield* b.held, "{}");
    }),
  ),
);

it.effect("sends what changed while the computer was away once it is back", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      yield* b.offers;

      yield* Ref.set(b.descriptor, descriptorOf("environment-other", "Other"));
      yield* a.write(`{"b":[]}`);
      yield* a.sendDue;
      const away = yield* a.state;
      assert.deepInclude(away, { current: false, problem: { reason: "unreachable" } });
      assert.isNotNull(away?.confirmedAt);
      assert.strictEqual(yield* b.held, `{"a":[]}`);
      assert.deepEqual(yield* b.offers, []);

      yield* Ref.set(b.descriptor, laptop);
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"b":[]}`);
      assert.deepInclude(yield* a.state, { current: true, problem: null });

      // A text that was saved and can't be read is not the one the computer has.
      a.breakSource();
      yield* a.write(`{"c":[]}`);
      yield* a.sendDue;
      assert.deepInclude(yield* a.state, { current: false, problem: { reason: "unreadable" } });

      yield* a.expireLinks;
      yield* a.sendDue;
      assert.deepInclude(yield* a.state, { current: false, problem: { reason: "link-ended" } });
    }),
  ),
);

it.effect("ends a copy with its link, and never when the sessions can't be read", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;

      yield* Ref.set(b.sessionsFail, true);
      assert.strictEqual((yield* b.held.pipe(Effect.flip))._tag, "CopiesUnavailableError");
      yield* Ref.set(b.sessionsFail, false);
      assert.strictEqual(yield* b.held, `{"a":[]}`);

      yield* Queue.take(b.changes);
      yield* a.links.unlink(laptop.environmentId);
      // Without anyone reading it.
      yield* Queue.take(b.changes);
      assert.isNull(yield* b.held);
      // The link made again brings it back, though its text never changed.
      yield* TestClock.adjust("1 second");
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"a":[]}`);
    }),
  ),
);

it.effect("tells which server is the main one, which stays known when its link expires", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      assert.isNull(yield* b.mainServer);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      const main = {
        id: yield* a.mainServerId,
        environmentId: linux.environmentId,
        label: linux.label,
      };
      assert.match(main.id, /^[0-9a-f]{32}$/);
      assert.deepStrictEqual(yield* b.mainServer, main);
      assert.strictEqual(yield* a.agentsAsk, false);
      yield* Ref.set(
        b.descriptor,
        descriptorOf("environment-laptop", "Laptop", {
          moorageCopies: [KIND],
          moorageMainServer: true,
        }),
      );
      yield* TestClock.adjust("15 minutes");
      yield* a.sendDue;
      assert.strictEqual(yield* a.agentsAsk, true);

      yield* TestClock.adjust("1 second");
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      assert.deepStrictEqual(yield* b.mainServer, main);
      yield* Ref.set(b.sessionsExpired, true);
      assert.isNull(yield* b.held);
      assert.deepStrictEqual(yield* b.mainServer, main);

      // A person who ends the link takes the computer out.
      yield* Ref.set(b.sessionsExpired, false);
      yield* TestClock.adjust("1 second");
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      while ((yield* Queue.size(b.changes)) > 0) yield* Queue.take(b.changes);
      yield* a.links.unlink(laptop.environmentId);
      yield* Queue.take(b.changes);
      yield* Effect.yieldNow;
      assert.isNull(yield* b.mainServer);
    }),
  ),
);

it.effect("asks nothing of a computer that does not take the kind, or that keeps its own", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      for (const [capabilities, reason] of [
        [{}, "older"],
        [{ moorageCopies: ["skills"] }, "older"],
        [{ moorageProducts: true, moorageCopies: [] }, "keeps-its-own"],
      ] as const) {
        yield* Ref.set(b.descriptor, descriptorOf("environment-laptop", "Laptop", capabilities));
        yield* TestClock.adjust("15 minutes");
        yield* a.sendDue;
        assert.deepInclude(yield* a.state, { current: false, problem: { reason } });
      }
      assert.deepEqual(yield* b.offers, []);
    }),
  ),
);

it.effect("takes a copy only from one full-access link, and only what its digest names", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      const http = yield* fetching;
      const copy = (body: string, from = linux): MoorageCopyRequest => ({
        kind: KIND,
        digest: copyDigest(body),
        from: { environmentId: from.environmentId, label: from.label },
        body,
      });
      const post = (
        token: string,
        content: string,
        { route = MOORAGE_COPIES_ROUTE, headers = {} }: { route?: string; headers?: object } = {},
      ) =>
        http
          .execute(
            HttpClientRequest.post(`${b.url}${route}`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${token}`, ...headers }),
              HttpClientRequest.bodyText(content, "application/json"),
            ),
          )
          .pipe(
            Effect.flatMap((response) =>
              Effect.map(response.json, (json) => [response.status, json] as const),
            ),
          );
      const session = (label: string, access: AuthMcpClientAccess, peerLink: boolean) =>
        b.auth
          .issueMcpClientSession({ label, access, peerLink, client: { deviceType: "bot" } })
          .pipe(Effect.map(({ token }) => token));
      const text = JSON.stringify(copy(`{"c":[]}`));

      const agent = yield* session("ChatGPT", "full-access", false);
      assert.deepEqual(yield* post(agent, text), [403, { error: "not_a_link_session" }]);
      for (const access of ["read-only", "auto"] as const)
        assert.deepEqual(yield* post(yield* session("Linux", access, true), text), [
          403,
          { error: "not_a_full_access_link" },
        ]);
      assert.deepEqual(yield* post("made-up", text), [401, { error: "unauthorized" }]);

      yield* linkTo(a.links, b, "full-access");
      const own = (yield* a.links.resolve(laptop.environmentId)).token;
      assert.deepEqual(yield* post(own, text, { headers: { origin: "https://example.com" } }), [
        403,
        { error: "origin_not_allowed" },
      ]);
      assert.deepEqual(
        yield* post(own, JSON.stringify({ ...copy(`{"c":[]}`), digest: copyDigest("other") })),
        [400, { error: "digest_mismatch" }],
      );
      assert.deepEqual(yield* post(own, " ".repeat(MOORAGE_COPY_MAX_BYTES + 1)), [
        413,
        { error: "too_large" },
      ]);
      assert.deepEqual(
        yield* post(own, "file", { route: `${MOORAGE_COPY_BLOBS_ROUTE}/${copyDigest("file")}` }),
        [409, { error: "not_asked" }],
      );
      assert.isNull(yield* b.held);

      yield* a.sendDue;
      const other = descriptorOf("environment-other", "Other", { moorageProducts: true });
      const second = yield* session("Other", "full-access", true);
      const fromOther = JSON.stringify(copy(`{"c":[]}`, other));
      assert.deepEqual(yield* post(second, fromOther), [
        409,
        {
          error: "other_home",
          by: "Linux",
          main: {
            id: yield* a.mainServerId,
            environmentId: linux.environmentId,
            label: "Linux",
            chosenAt: 0,
            over: [],
          },
        },
      ]);
      assert.strictEqual(yield* b.held, `{"a":[]}`);
      yield* a.links.unlink(laptop.environmentId);
      assert.deepEqual(yield* post(second, fromOther), [200, { status: "current" }]);
      assert.strictEqual(yield* b.held, `{"c":[]}`);
    }),
  ),
);

it.effect("keeps the old copy in use until every blob of the new one is there", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux("{}");
      yield* linkTo(a.links, b, "full-access");
      const [one, two] = ["one", "two"].map((text) => new TextEncoder().encode(text)) as [
        Uint8Array,
        Uint8Array,
      ];
      const blobOf = (bytes: Uint8Array) =>
        b.copies.read(KIND).pipe(Effect.flatMap((copy) => copy!.blob(copyDigest(bytes))));
      yield* a.write(`{"v1":[]}`, [one]);
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"v1":[]}`);
      assert.deepEqual(yield* blobOf(one), one);

      const before = yield* b.copies.read(KIND);
      yield* a.write(`{"v2":[]}`);
      yield* a.sendDue;
      const { token } = yield* a.links.resolve(laptop.environmentId);
      const http = yield* fetching;
      const send = (route: string, content: string) =>
        http
          .execute(
            HttpClientRequest.post(`${b.url}${route}`).pipe(
              HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
              HttpClientRequest.bodyText(content, "application/json"),
            ),
          )
          .pipe(Effect.flatMap((response) => response.json));
      const third: MoorageCopyRequest = {
        kind: KIND,
        digest: copyDigest(`{"v3":[]}`),
        from: { environmentId: linux.environmentId, label: linux.label },
        body: `{"v3":[]}`,
        blobs: [copyDigest(two)],
      };
      const missing = { status: "missing", blobs: [copyDigest(two)] };
      assert.deepEqual(yield* send(MOORAGE_COPIES_ROUTE, JSON.stringify(third)), missing);
      assert.deepEqual(yield* send(`${MOORAGE_COPY_BLOBS_ROUTE}/${copyDigest(two)}`, "tw0"), {
        error: "digest_mismatch",
      });
      assert.deepEqual(yield* send(MOORAGE_COPIES_ROUTE, JSON.stringify(third)), missing);
      assert.strictEqual(yield* b.held, `{"v2":[]}`);

      yield* a.write(`{"v3":[]}`, [two]);
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"v3":[]}`);
      assert.deepEqual(yield* blobOf(two), two);
      assert.deepEqual(yield* b.blobs, [copyDigest(two)]);
      // Read before the change: its file is gone, and it says to start over.
      assert.strictEqual(
        (yield* before!.blob(copyDigest(one)).pipe(Effect.flip))._tag,
        "CopyReplacedError",
      );
    }),
  ),
);

/** A copy as the home posts it, over a link's own token. */
const postCopy = Effect.fn(function* (
  url: string,
  token: string,
  body: string,
  blobs: ReadonlyArray<string> = [],
) {
  const http = yield* fetching;
  const copy: MoorageCopyRequest = {
    kind: KIND,
    digest: copyDigest(body),
    from: { environmentId: linux.environmentId, label: linux.label },
    body,
    blobs,
  };
  const response = yield* http.execute(
    HttpClientRequest.post(`${url}${MOORAGE_COPIES_ROUTE}`).pipe(
      HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
      HttpClientRequest.bodyText(JSON.stringify(copy), "application/json"),
    ),
  );
  return [response.status, yield* response.json] as const;
});

it.effect("a request of a link that was made again meanwhile changes nothing", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      const old = (yield* a.links.resolve(laptop.environmentId)).token;

      const arrived = yield* Deferred.make<void>();
      const goOn = yield* Deferred.make<void>();
      b.holdOffers(Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(goOn))));
      const late = yield* postCopy(b.url, old, `{"a":[]}`).pipe(Effect.forkScoped);
      yield* Deferred.await(arrived);
      b.holdOffers(Effect.void);
      yield* TestClock.adjust("1 second");
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"a":[]}`);

      yield* Deferred.succeed(goOn, undefined);
      assert.deepEqual(yield* Fiber.join(late), [401, { error: "link_ended" }]);
      assert.strictEqual(yield* b.held, `{"a":[]}`);
    }),
  ),
);

it.effect("ends a copy once the policy there turns links off", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      for (const limits of [
        { linkedEnvironments: false },
        { maxRuntimeMode: "approval-required" },
      ] as const) {
        b.policy.managedPolicy = undefined;
        yield* TestClock.adjust("15 minutes");
        yield* a.sendDue;
        assert.strictEqual(yield* b.held, `{"a":[]}`);
        b.policy.managedPolicy = { organization: "Example", lockedSettings: [], limits };
        assert.isNull(yield* b.held);
      }
    }),
  ),
);

it.effect("keeps no blobs of an offer that another one followed", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux("{}");
      yield* linkTo(a.links, b, "full-access");
      const { token } = yield* a.links.resolve(laptop.environmentId);
      const http = yield* fetching;
      const never = copyDigest("never sent");
      for (const file of ["one", "two", "three"]) {
        const digest = copyDigest(file);
        yield* postCopy(b.url, token, `{"${file}":[]}`, [digest, never]);
        const kept = yield* http.execute(
          HttpClientRequest.post(`${b.url}${MOORAGE_COPY_BLOBS_ROUTE}/${digest}`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
            HttpClientRequest.bodyText(file, "application/octet-stream"),
          ),
        );
        assert.strictEqual(kept.status, 204);
        // The offer again: what already came for it stays.
        assert.deepEqual(yield* postCopy(b.url, token, `{"${file}":[]}`, [digest, never]), [
          200,
          { status: "missing", blobs: [never] },
        ]);
      }
      assert.deepEqual(yield* b.blobs, [copyDigest("three")]);
    }),
  ),
);

it.effect("a computer that stops answering holds up no other", () =>
  run(
    Effect.gen(function* () {
      const stalled = yield* serveLaptop;
      const other = yield* serve(
        descriptorOf("environment-two", "Two", { moorageCopies: [KIND] }),
      ).pipe(Effect.provide(yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest))));
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, stalled, "full-access");
      yield* linkTo(a.links, other, "full-access");
      yield* a.sendDue;
      yield* Queue.take(other.changes);

      const arrived = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      stalled.holdOffers(
        Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      yield* a.write(`{"b":[]}`);
      yield* Deferred.await(arrived);
      yield* Queue.take(other.changes);
      yield* a.write(`{"c":[]}`);
      yield* Queue.take(other.changes);
      assert.strictEqual(yield* other.held, `{"c":[]}`);

      // It gets the newest as soon as it answers, not a round later.
      yield* Queue.take(stalled.changes);
      yield* Deferred.succeed(release, undefined);
      yield* Queue.take(stalled.changes);
      yield* Queue.take(stalled.changes);
      assert.strictEqual(yield* stalled.held, `{"c":[]}`);
    }),
  ),
);

it.effect("refuses a copy its threads could not read, and keeps the one before", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":[]}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      const entry = { kind: "shared", slug: "all", name: "All", version: 1, text: "Plain words." };
      yield* a.write(JSON.stringify({ "github.com/example/app": [entry] }));
      yield* a.sendDue;
      assert.deepInclude(yield* a.state, { current: false, problem: { reason: "older" } });
      assert.strictEqual(yield* b.held, `{"a":[]}`);
    }),
  ),
);

it.effect("a computer that is back says so for every kind, also one that did not change", () =>
  run(
    Effect.gen(function* () {
      const kinds = { moorageCopies: [KIND, "skills"] };
      const b = yield* serve(descriptorOf("environment-laptop", "Laptop", kinds));
      const a = yield* startLinux(`{"a":[]}`, linux, [
        {
          kind: "skills",
          changes: Stream.empty,
          body: Effect.succeed({ body: `{"skills":[],"repositories":{}}`, blobs: [] }),
          blob: () => Effect.succeed(null),
        },
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      const back = yield* Ref.get(b.descriptor);
      yield* Ref.set(b.descriptor, descriptorOf("environment-other", "Other"));
      yield* TestClock.adjust("15 minutes");
      yield* a.write(`{"b":[]}`);
      yield* a.sendDue;
      const reasons = Effect.map(a.states, (copies) =>
        copies.map(({ problem }) => problem?.reason),
      );
      assert.deepEqual(yield* reasons, ["unreachable", "unreachable"]);
      yield* Ref.set(b.descriptor, back);
      yield* a.sendDue;
      assert.deepEqual(yield* reasons, [undefined, undefined]);
    }),
  ),
);
