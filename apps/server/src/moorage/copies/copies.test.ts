import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  MOORAGE_COPIES_ROUTE,
  MOORAGE_COPY_BLOBS_ROUTE,
  MOORAGE_COPY_MAX_BYTES,
  type MoorageCopyRequest,
} from "@t3tools/contracts/moorageCopies";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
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
const serveLaptop = Effect.gen(function* () {
  const built = yield* Deferred.make<ReceivedCopies.ReceivedCopies["Service"]>();
  const offers = yield* Ref.make<ReadonlyArray<string>>([]);
  const sessionsFail = yield* Ref.make(false);
  const layerSessions = Layer.effect(
    SessionStore.SessionStore,
    Effect.map(SessionStore.SessionStore, (sessions) => ({
      ...sessions,
      verifyActive: (sessionId) =>
        Effect.flatMap(Ref.get(sessionsFail), (fail) =>
          fail
            ? Effect.fail(
                new SessionStore.SessionCredentialVerificationError({
                  sessionId,
                  cause: "disk I/O error",
                }),
              )
            : sessions.verifyActive(sessionId),
        ),
    })),
  );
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
          ]).pipe(Effect.andThen(copies.offer(request, sessionId))),
      };
    }),
  ).pipe(
    Layer.provide(ReceivedCopies.layer.pipe(Layer.provide(layerSessions))),
    Layer.provide(Layer.fresh(MoorageDatabase.layerMemory)),
  );
  const peer = yield* servePeer(
    laptop,
    Layer.empty,
    CopyHttp.layer.pipe(Layer.provideMerge(layerCopies)),
  );
  const copies = yield* Deferred.await(built);
  return {
    ...peer,
    copies,
    sessionsFail,
    held: copies.read(KIND).pipe(Effect.map((copy) => copy?.body ?? null)),
    /** What it was asked since the last look. */
    offers: Ref.getAndSet(offers, []),
  };
});

/** The server that keeps Products, with one source whose state the test sets. */
const startLinux = Effect.fn(function* (first: string, descriptor = linux) {
  const content = yield* Ref.make<CopySender.CopyContent>({ body: first, blobs: new Map() });
  const changed = yield* PubSub.unbounded<void>();
  const linking = yield* layerLinkingEnvironment(descriptor).pipe(Layer.build);
  const sending = yield* Layer.effect(
    CopySender.CopySender,
    CopySender.make([{ kind: KIND, changes: Stream.fromPubSub(changed), body: Ref.get(content) }]),
  ).pipe(
    Layer.provide(Layer.fresh(MoorageDatabase.layerMemory)),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  const links = Context.get(linking, PeerLinks.PeerLinks);
  const sender = Context.get(sending, CopySender.CopySender);
  return {
    links,
    sendDue: sender.sendDue,
    state: sender.sent.pipe(Effect.map(({ computers }) => computers[0]?.copies[0])),
    /** As a save there: what notices it is the source's `changes`. */
    write: (body: string, blobs: ReadonlyArray<Uint8Array> = []) =>
      Ref.set(content, {
        body,
        blobs: new Map(blobs.map((bytes) => [copyDigest(bytes), bytes])),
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
      const changes = yield* Queue.unbounded<void>();
      yield* b.copies.changes.pipe(
        Stream.runForEach(() => Queue.offer(changes, undefined)),
        Effect.forkScoped,
      );
      const a = yield* startLinux(`{"a":1}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      assert.deepEqual(yield* b.offers, ["digest", "body"]);
      assert.strictEqual(yield* b.held, `{"a":1}`);
      assert.deepInclude(yield* a.state, { current: true, problem: null });
      yield* Queue.take(changes);

      yield* a.sendDue;
      assert.deepEqual(yield* b.offers, []);
      yield* TestClock.adjust("15 minutes");
      yield* a.sendDue;
      assert.deepEqual(yield* b.offers, ["digest"]);

      yield* a.write(`{"a":2}`);
      yield* Queue.take(changes);
      assert.strictEqual(yield* b.held, `{"a":2}`);
      yield* a.write("{}");
      yield* Queue.take(changes);
      assert.strictEqual(yield* b.held, "{}");
    }),
  ),
);

it.effect("sends what changed while the computer was away once it is back", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":1}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      yield* b.offers;

      yield* Ref.set(b.descriptor, descriptorOf("environment-other", "Other"));
      yield* a.write(`{"a":2}`);
      yield* a.sendDue;
      const away = yield* a.state;
      assert.deepInclude(away, { current: false, problem: { reason: "unreachable" } });
      assert.isNotNull(away?.confirmedAt);
      assert.strictEqual(yield* b.held, `{"a":1}`);
      assert.deepEqual(yield* b.offers, []);

      yield* Ref.set(b.descriptor, laptop);
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"a":2}`);
      assert.deepInclude(yield* a.state, { current: true, problem: null });
    }),
  ),
);

it.effect("ends a copy with its link, and never when the sessions can't be read", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":1}`);
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;

      yield* Ref.set(b.sessionsFail, true);
      assert.strictEqual((yield* b.held.pipe(Effect.flip))._tag, "CopiesUnavailableError");
      yield* Ref.set(b.sessionsFail, false);
      assert.strictEqual(yield* b.held, `{"a":1}`);

      const ended = yield* Deferred.make<void>();
      yield* b.copies.changes.pipe(
        Stream.runForEach(() => Deferred.succeed(ended, undefined)),
        Effect.forkScoped,
      );
      yield* a.links.unlink(laptop.environmentId);
      // Without anyone reading it.
      yield* Deferred.await(ended);
      assert.isNull(yield* b.held);
      // The link made again brings it back, though its text never changed.
      yield* TestClock.adjust("1 second");
      yield* linkTo(a.links, b, "full-access");
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"a":1}`);
    }),
  ),
);

it.effect("asks nothing of a computer that does not take the kind, or that keeps its own", () =>
  run(
    Effect.gen(function* () {
      const b = yield* serveLaptop;
      const a = yield* startLinux(`{"a":1}`);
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
      const a = yield* startLinux(`{"a":1}`);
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
      const text = JSON.stringify(copy(`{"b":1}`));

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
        yield* post(own, JSON.stringify({ ...copy(`{"b":1}`), digest: copyDigest("other") })),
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
      const fromOther = JSON.stringify(copy(`{"b":1}`, other));
      assert.deepEqual(yield* post(second, fromOther), [409, { error: "other_home", by: "Linux" }]);
      assert.strictEqual(yield* b.held, `{"a":1}`);
      yield* a.links.unlink(laptop.environmentId);
      assert.deepEqual(yield* post(second, fromOther), [200, { status: "current" }]);
      assert.strictEqual(yield* b.held, `{"b":1}`);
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
      yield* a.write(`{"v":1}`, [one]);
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"v":1}`);
      assert.deepEqual(yield* b.copies.blob(copyDigest(one)), one);

      yield* a.write(`{"v":2}`);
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
        digest: copyDigest(`{"v":3}`),
        from: { environmentId: linux.environmentId, label: linux.label },
        body: `{"v":3}`,
        blobs: [copyDigest(two)],
      };
      const missing = { status: "missing", blobs: [copyDigest(two)] };
      assert.deepEqual(yield* send(MOORAGE_COPIES_ROUTE, JSON.stringify(third)), missing);
      assert.deepEqual(yield* send(`${MOORAGE_COPY_BLOBS_ROUTE}/${copyDigest(two)}`, "tw0"), {
        error: "digest_mismatch",
      });
      assert.deepEqual(yield* send(MOORAGE_COPIES_ROUTE, JSON.stringify(third)), missing);
      assert.strictEqual(yield* b.held, `{"v":2}`);

      yield* a.write(`{"v":3}`, [two]);
      yield* a.sendDue;
      assert.strictEqual(yield* b.held, `{"v":3}`);
      assert.deepEqual(yield* b.copies.blob(copyDigest(two)), two);
      assert.isNull(yield* b.copies.blob(copyDigest(one)));
    }),
  ),
);
