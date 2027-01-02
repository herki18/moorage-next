import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { MOORAGE_INSTRUCTIONS_MAX_BYTES } from "@t3tools/contracts/moorageInstructions";
import { MOORAGE_CHECKS_MAX_LENGTH } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import {
  buildProductInstructions,
  type ProductInstructions,
  productInstructionSections,
  subagentInstructions,
} from "@t3tools/provider-core/server/moorageInstructions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import { layerEnvironmentAuth } from "../../peer/PeerLinks.testkit.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.ts";
import { copyDigest } from "../copies/copyDigest.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as InstructionStore from "../products/InstructionStore.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { instructionCopySource } from "./instructionCopy.ts";
import * as ThreadInstructions from "./ThreadInstructions.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };
const AGENT: MoorageWorkActor = { type: "agent", name: "Claude in “Fix sharing”" };
const threadOf = (thread: string) => ({
  environmentId: EnvironmentId.make("laptop"),
  threadId: ThreadId.make(thread),
});
const remote = (canonicalKey: string): RepositoryIdentity => ({
  canonicalKey,
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `https://${canonicalKey}.git`,
  },
});
const FOLDERS: Record<string, RepositoryIdentity | null> = {
  "/app": remote("github.com/example/app"),
  "/app-worktree": remote("github.com/Example/App"),
  "/api": remote("github.com/example/api"),
  // Git names the original as this checkout's repository, and `origin` as the fork.
  "/fork": { ...remote("github.com/upstream/app"), origin: remote("github.com/example/app") },
  "/other-fork": { ...remote("github.com/example/app"), origin: remote("github.com/me/app") },
  "/scratch": null,
};

const layerIdentities = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
  resolve: (cwd) =>
    cwd === "/stalled"
      ? Effect.fail(new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }))
      : Effect.succeed(FOLDERS[cwd] ?? null),
});

const layer = Layer.merge(
  ThreadInstructions.layer.pipe(
    Layer.provide(MoorageDatabase.layerMemory),
    Layer.provide(layerIdentities),
  ),
  ProductStore.layer,
).pipe(
  Layer.provideMerge(InstructionStore.layer),
  Layer.provide(ProductsDatabase.layerMemory),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-instructions-test-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

const layerCopied = ThreadInstructions.layer.pipe(
  Layer.provideMerge(ReceivedCopies.layer),
  Layer.provideMerge(Layer.fresh(MoorageDatabase.layerMemory)),
  Layer.provide(layerIdentities),
  Layer.provideMerge(layerEnvironmentAuth("moorage-copied-instructions-test-")),
);

const PRODUCT = { kind: "product", slug: "wayfarer" } as const;
const APP = { kind: "project", slug: "app" } as const;
const API = { kind: "project", slug: "api" } as const;

/** What people wrote of it. */
const written = (found: ReadonlyArray<ProductInstructions>) =>
  found.filter(({ kind }) => kind !== "delivery");

const setup = Effect.gen(function* () {
  const products = yield* ProductStore.ProductStore;
  const store = yield* InstructionStore.InstructionStore;
  const threads = yield* ThreadInstructions.ThreadInstructions;
  yield* products.addProduct({ name: "Wayfarer" });
  yield* products.addProject({ product: "wayfarer", repository: "github.com/example/app" });
  yield* products.addProject({ product: "wayfarer", repository: "github.com/example/api" });
  const write = (owner: typeof PRODUCT | typeof APP | typeof API, text: string, from = 0) =>
    store.save({ owner, text, expectedVersion: from }, PERSON);
  const id = ThreadId.make("thread:one");
  const shown = Effect.map((found: ReadonlyArray<ProductInstructions>) =>
    written(found).map(({ slug, version, text }) => [slug, version, text]),
  );
  const forTurn = (...folders: ReadonlyArray<string>) =>
    shown(threads.forTurn({ threadId: id, folders }));
  const forkTurn = (...folders: ReadonlyArray<string>) =>
    shown(threads.forTurn({ threadId: ThreadId.make("thread:fork"), forkedFrom: id, folders }));
  /** As a turn that starts there. */
  const turn = Effect.fnUntraced(function* (...folders: ReadonlyArray<string>) {
    yield* threads.received(id, yield* threads.forTurn({ threadId: id, folders }));
    return yield* forTurn(...folders);
  });
  const ofThread = (...folders: ReadonlyArray<string>) =>
    threads.ofThread({ threadId: id, folders });
  const ofFork = (...folders: ReadonlyArray<string>) =>
    threads.ofThread({ threadId: ThreadId.make("thread:fork"), forkedFrom: id, folders });
  return { products, store, write, forTurn, forkTurn, ofFork, ofThread, turn };
});

describe("ThreadInstructions", () => {
  it.effect(
    "gives a checkout its own Project's text after its Product's, and a fork the fork's",
    () =>
      Effect.gen(function* () {
        const { write, forTurn } = yield* setup;
        yield* write(PRODUCT, "Plain words.");
        yield* write(APP, "Tabs.");
        yield* write(API, "Spaces.");
        const app = [
          ["wayfarer", 1, "Plain words."],
          ["app", 1, "Tabs."],
        ];
        assert.deepEqual(yield* forTurn("/app"), app);
        assert.deepEqual(yield* forTurn("/app-worktree"), app);
        assert.deepEqual(yield* forTurn("/fork"), app);
        assert.deepEqual(yield* forTurn("/other-fork"), []);
        assert.deepEqual(yield* forTurn("/scratch"), []);
        assert.deepEqual(yield* forTurn("/app", "/scratch", "/api", "/app-worktree"), [
          ...app,
          ["api", 1, "Spaces."],
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "tells a thread that a text it got has ended, and keeps it when Git does not answer",
    () =>
      Effect.gen(function* () {
        const { products, write, forTurn, forkTurn, ofFork, ofThread, turn } = yield* setup;
        yield* write(PRODUCT, "Plain words.");
        yield* write(APP, "Tabs.");
        const both = yield* turn("/app");
        assert.deepEqual(yield* forTurn("/stalled"), both);

        yield* write(APP, "", 1);
        const ended = [
          ["wayfarer", 1, "Plain words."],
          ["app", 0, ""],
        ];
        assert.deepEqual(yield* turn("/app"), ended);
        // A fork made now starts with the conversation that got the text.
        assert.deepEqual(yield* forkTurn("/app"), ended);
        // Still said on later turns: a compaction can bring the old text back into a summary.
        assert.deepEqual(yield* turn("/app"), ended);
        yield* write(APP, "Spaces.", 2);
        assert.deepEqual((yield* turn("/app"))[1], ["app", 3, "Spaces."]);
        // What a person sees of it: a newer version counts only when its words differ.
        yield* write(APP, "Tabs.", 3);
        assert.deepEqual((yield* ofThread("/app")).next?.[1]?.text, "Tabs.");
        yield* write(APP, "Spaces.", 4);
        assert.isNull((yield* ofThread("/app")).next);
        // A fork that has not run yet holds what its parent was told.
        assert.deepInclude(yield* ofFork("/app"), { forked: true, next: null });

        const { products: list } = yield* products.list;
        yield* products.removeProduct({ slug: "wayfarer", expectedRevision: list[0]!.revision });
        assert.deepEqual(yield* forTurn("/app"), [
          ["wayfarer", 0, ""],
          ["app", 0, ""],
        ]);
      }).pipe(Effect.provide(layer)),
  );
});

it.effect("tells a thread its Project's delivery branch, as it is now", () =>
  Effect.gen(function* () {
    const { products, ofThread } = yield* setup;
    const threads = yield* ThreadInstructions.ThreadInstructions;
    const threadId = ThreadId.make("thread:one");
    const told = Effect.gen(function* () {
      const given = yield* threads.forTurn({ threadId, folders: ["/app-worktree"] });
      yield* threads.received(threadId, given);
      return buildProductInstructions(given);
    });
    const before = yield* told;
    assert.include(before, "<project_delivery>");
    assert.include(before, "`main`");

    yield* products.changeProject({ slug: "app", expectedRevision: 1, branch: "develop" });
    assert.include(yield* told, "`develop`");
    // It is no text of a person's, and a provider's own subagents open no pull request.
    assert.deepInclude(yield* ofThread("/app"), { received: [], next: null });
    assert.deepEqual(
      subagentInstructions(yield* threads.forTurn({ threadId, folders: ["/app"] })),
      [],
    );
  }).pipe(Effect.provide(layer)),
);

describe("a Project's checks", () => {
  it.effect("reach its threads and no others, follow a change, and fit what Codex takes", () =>
    Effect.gen(function* () {
      const { products } = yield* setup;
      const threads = yield* ThreadInstructions.ThreadInstructions;
      const threadId = ThreadId.make("thread:checks");
      const told = (folder: string) =>
        Effect.map(threads.forTurn({ threadId, folders: [folder] }), buildProductInstructions);
      const setChecks = Effect.fnUntraced(function* (checks: string) {
        const { products: list } = yield* products.list;
        const app = list[0]!.projects.find(({ slug }) => slug === "app")!;
        yield* products.changeProject({ slug: "app", expectedRevision: app.revision, checks });
      });
      assert.notInclude(yield* told("/app"), "checks");

      yield* setChecks("CARGO_BUILD_JOBS=8 cargo check --locked");
      assert.include(yield* told("/app"), "`CARGO_BUILD_JOBS=8 cargo check --locked`");
      assert.include(yield* told("/app"), '"Checks: not run" and why.');
      assert.notInclude(yield* told("/api"), "cargo");

      // The longest allowed, and one saved before there was a limit.
      for (const length of [MOORAGE_CHECKS_MAX_LENGTH, 4_000]) {
        yield* setChecks("字".repeat(length));
        assert.include(yield* told("/app"), '"Checks: not run');
        for (const section of productInstructionSections(
          yield* threads.forTurn({ threadId, folders: ["/app"] }),
        ))
          assert.isBelow(Buffer.byteLength(section), CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
      }

      yield* setChecks("");
      assert.notInclude(yield* told("/app"), "checks");
    }).pipe(Effect.provide(layer)),
  );
});

describe("ThreadInstructions on a server that keeps no Products", () => {
  it.effect("gives the copy, keeps it when it can't be read, and ends it with its link", () =>
    Effect.gen(function* () {
      const { body } = yield* Effect.gen(function* () {
        const { store, write } = yield* setup;
        yield* write(PRODUCT, "Plain words.");
        yield* write(APP, "Tabs.");
        const by: MoorageWorkActor = { type: "agent", name: "Someone" };
        const threadId = ThreadId.make("thread:asks");
        yield* store.suggest({ owner: APP, text: "Spaces.", reason: "", base: 1, threadId }, by);
        yield* store.suggest({ owner: API, text: "Dots.", reason: "", base: 0, threadId }, by);
        return yield* (yield* instructionCopySource)[0]!.body;
      }).pipe(Effect.provide(layer));

      const threads = yield* ThreadInstructions.ThreadInstructions;
      const copies = yield* ReceivedCopies.ReceivedCopies;
      const sessions = yield* SessionStore.SessionStore;
      const { sql } = yield* MoorageDatabase.MoorageDatabase;
      const { sessionId } = yield* sessions.issue({ subject: "mcp-client", peerLink: true });
      const from = { environmentId: EnvironmentId.make("environment:linux"), label: "Linux" };
      yield* copies.offer(
        { kind: "instructions", digest: copyDigest(body), from, body },
        sessionId,
      );
      const threadId = ThreadId.make("thread:laptop");
      const given = (folder: string) =>
        threads
          .forTurn({ threadId, folders: [folder] })
          .pipe(Effect.map((found) => written(found).map(({ slug, text }) => [slug, text])));
      const delivery = (folder: string) =>
        threads
          .forTurn({ threadId, folders: [folder] })
          .pipe(Effect.map((found) => found.find(({ kind }) => kind === "delivery")?.text));
      const both = [
        ["wayfarer", "Plain words."],
        ["app", "Tabs."],
      ];
      assert.deepEqual(yield* given("/app"), both);
      // A Project without a text of its own still gets its Product's.
      assert.deepEqual(yield* given("/api"), [["wayfarer", "Plain words."]]);
      assert.include(yield* delivery("/api"), "`main`");
      assert.deepEqual(yield* given("/other-fork"), []);
      yield* threads.received(threadId, yield* threads.forTurn({ threadId, folders: ["/app"] }));

      const origin = threads
        .ofThread({ threadId, folders: ["/app"] })
        .pipe(Effect.map(({ kept, copy }) => ({ kept, from: copy?.from })));
      assert.deepEqual(yield* origin, { kept: true, from: "Linux" });

      yield* sql`ALTER TABLE copies_received RENAME TO away`;
      assert.deepEqual(yield* given("/app"), both);
      yield* sql`ALTER TABLE away RENAME TO copies_received`;
      yield* sessions.revoke(sessionId);
      assert.deepEqual(yield* given("/app"), [
        ["wayfarer", ""],
        ["app", ""],
      ]);
      assert.deepEqual(yield* origin, { kept: false, from: undefined });
    }).pipe(Effect.provide(layerCopied)),
  );
});

describe("InstructionStore", () => {
  it.effect("keeps every version, and never one over a newer text or over the limit", () =>
    Effect.gen(function* () {
      const { store, write } = yield* setup;
      yield* write(APP, "First.\r\n");
      yield* write(APP, "Second.", 1);
      assert.strictEqual(
        (yield* write(APP, "Mine.", 1).pipe(Effect.flip))._tag,
        "MoorageInstructionsChangedError",
      );
      assert.strictEqual(
        (yield* write(APP, "é".repeat(MOORAGE_INSTRUCTIONS_MAX_BYTES / 2 + 1), 2).pipe(Effect.flip))
          ._tag,
        "MoorageInstructionsTooLongError",
      );
      const now = yield* write(APP, "Second.", 2);
      assert.deepInclude(now, { text: "Second.", version: 2 });
      assert.deepEqual(
        now.versions.map(({ version }) => version),
        [2, 1],
      );
      assert.deepEqual(yield* store.version({ owner: APP, version: 1 }), { text: "First." });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("changes nothing for an agent's suggestion until a person approves it", () =>
    Effect.gen(function* () {
      const { store, write, forTurn } = yield* setup;
      yield* write(APP, "Tabs.");
      const suggest = (thread: string, text: string, base: number) =>
        store.suggest(
          { owner: APP, text, reason: "Seen twice.", base, threadId: ThreadId.make(thread) },
          { ...AGENT, thread: threadOf(thread) },
        );
      const waiting = Effect.map(store.get(APP), ({ suggestions }) =>
        suggestions.map(({ text }) => text),
      );
      assert.isNull(yield* suggest("a", "Tabs. ", 1));
      yield* suggest("a", "Spaces.", 1);
      const kept = yield* suggest("a", "Two spaces.", 1);
      const other = yield* suggest("b", "Four spaces.", 1);
      assert.deepEqual(yield* waiting, ["Two spaces.", "Four spaces."]);
      assert.deepEqual(yield* store.waiting, {
        owners: [
          {
            ...APP,
            count: 2,
            suggestions: [
              { id: kept!.id, thread: threadOf("a") },
              { id: other!.id, thread: threadOf("b") },
            ],
          },
        ],
      });
      assert.deepEqual((yield* forTurn("/app"))[0], ["app", 1, "Tabs."]);

      // The person saves their own text before they decide.
      yield* write(APP, "Tabs, always.", 1);
      const approve = (id: number, expectedVersion: number) =>
        store.decide({ suggestion: id, decision: "approve", expectedVersion });
      assert.strictEqual(
        (yield* approve(kept!.id, 1).pipe(Effect.flip))._tag,
        "MoorageInstructionsChangedError",
      );
      assert.deepEqual(yield* waiting, ["Two spaces.", "Four spaces."]);
      const now = yield* approve(kept!.id, 2);
      assert.deepInclude(now, { text: "Two spaces.", version: 3 });
      assert.deepEqual(now.versions[0]?.by, { ...AGENT, thread: threadOf("a") });
      assert.deepEqual((yield* forTurn("/app"))[0], ["app", 3, "Two spaces."]);

      yield* store.decide({ suggestion: other!.id, decision: "reject", expectedVersion: 3 });
      assert.deepInclude(yield* store.get(APP), { version: 3, suggestions: [] });
      assert.strictEqual(
        (yield* approve(other!.id, 3).pipe(Effect.flip))._tag,
        "MoorageInstructionsSuggestionGoneError",
      );
      // An agent has to read the newest text before it suggests another.
      assert.strictEqual(
        (yield* suggest("c", "One space.", 1).pipe(Effect.flip))._tag,
        "MoorageInstructionsChangedError",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a removed Project's text for its repository alone, and no Product's", () =>
    Effect.gen(function* () {
      const { products, store, write, turn } = yield* setup;
      yield* write(PRODUCT, "Old product.");
      yield* write(APP, "Old project.");
      yield* write(APP, "Newer project.", 1);
      yield* store.suggest(
        { owner: APP, text: "x", reason: "y", base: 2, threadId: ThreadId.make("a") },
        AGENT,
      );
      yield* turn("/app");
      yield* products.removeProduct({ slug: "wayfarer", expectedRevision: 1 });
      assert.deepEqual(yield* turn("/app"), [
        ["wayfarer", 0, ""],
        ["app", 0, ""],
      ]);

      yield* products.addProduct({ name: "Wayfarer" });
      const add = (repository: string) => products.addProject({ product: "wayfarer", repository });
      const other = yield* add("github.com/another/app");
      assert.notStrictEqual(other.slug, "app");
      const none = { text: "", version: 0, versions: [], suggestions: [] };
      assert.deepInclude(yield* store.get({ kind: "project", slug: other.slug }), none);
      assert.deepInclude(yield* store.get(PRODUCT), none);

      assert.strictEqual((yield* add("git@github.com:Example/App.git")).slug, "app");
      const back = yield* store.get(APP);
      assert.deepInclude(back, { text: "Newer project.", version: 2, suggestions: [] });
      assert.lengthOf(back.versions, 2);
      assert.deepEqual(yield* turn("/app"), [
        ["app", 2, "Newer project."],
        ["wayfarer", 0, ""],
      ]);
    }).pipe(Effect.provide(layer)),
  );
});
