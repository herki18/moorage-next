import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell, liveThreadsLayer } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProductsDatabase from "../../products/ProductsDatabase.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as WorkDatabase from "../WorkDatabase.ts";
import * as WorkStore from "../WorkStore.ts";
import * as WorkHandlers from "./handlers.ts";
import { WorkToolkit } from "./tools.ts";

const HOME = EnvironmentId.make("home");
const THREAD = ThreadId.make("Fix sharing");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  threadId: ThreadId = THREAD,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: HOME,
  requestNamespace: "provider-session-1",
  thread: {
    threadId,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const layerWork = WorkStore.layer.pipe(
  Layer.provide(WorkDatabase.layerMemory),
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-work-tools-test-" }).pipe(
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  ),
);

const HELPER = ThreadId.make("Tidy up old items");
const HELPER_OF_HELPER = ThreadId.make("Check one item");
/** Threads of their own, one opened and one forked by the agent of `Fix sharing`, and a schedule's. */
const LAUNCHED = ThreadId.make("Look at the old trips");
const FORK = ThreadId.make("Fix sharing fork");
const SCHEDULED = ThreadId.make("Every morning");
const STARTED_BY: Partial<Record<string, ThreadId>> = {
  [HELPER]: THREAD,
  [HELPER_OF_HELPER]: HELPER,
  [FORK]: THREAD,
};

type Said = Pick<OrchestrationV2ConversationMessage, "text"> &
  Partial<OrchestrationV2ConversationMessage> & {
    /** What became of the run it started. */
    readonly run?: "cancelled" | "rolled_back";
  };
/** `Fix sharing` and the threads its agent and that agent's helper started, with their messages. */
const layerThreads = (messages: Partial<Record<string, ReadonlyArray<Said>>>) =>
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) => {
      const shellOf = (threadId: ThreadId) => {
        const parentThreadId = STARTED_BY[threadId] ?? null;
        const typed = (messages[threadId] ?? []).some(
          ({ createdBy = "user", scheduledTaskId }) =>
            createdBy === "user" && scheduledTaskId === undefined,
        );
        return {
          ...liveThreadShell(threadId),
          createdBy: threadId === THREAD ? ("user" as const) : ("agent" as const),
          ...(threadId === LAUNCHED ? { launchedFrom: { threadId: THREAD } } : {}),
          latestUserAuthoredMessageAt: typed ? DateTime.makeUnsafe(0) : null,
          lineage: {
            rootThreadId: THREAD,
            parentThreadId,
            relationshipToParent:
              threadId === FORK
                ? ("fork" as const)
                : parentThreadId === null
                  ? null
                  : ("subagent" as const),
          },
        };
      };
      const getThreadRecords = (threadId: ThreadId) =>
        Effect.succeed({
          thread: shellOf(threadId),
          runs: (messages[threadId] ?? []).flatMap(({ run }, index) =>
            run === undefined ? [] : [{ id: `run:${index}`, status: run, startedAt: null }],
          ),
          messages: (messages[threadId] ?? []).map(({ run: _run, ...message }, index) => ({
            id: `message:${threadId}:${index}`,
            runId: `run:${index}`,
            threadId,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            createdAt: DateTime.makeUnsafe(index),
            updatedAt: DateTime.makeUnsafe(index),
            ...message,
          })),
        });
      return ThreadManagementService.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) => Effect.succeed(shellOf(threadId)),
        getThreadRecords: getThreadRecords as unknown as typeof real.getThreadRecords,
      });
    }),
  ).pipe(Layer.provide(liveThreadsLayer));

const setup = Effect.fnUntraced(function* (
  messages: Partial<Record<string, ReadonlyArray<Said>>> = {},
) {
  const built = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(WorkHandlers.layer).pipe(
      Layer.provideMerge(layerWork),
      Layer.provideMerge(layerThreads(messages)),
    ),
  );
  const toolkit = yield* WorkToolkit.pipe(Effect.provideContext(built));
  const call = <Name extends keyof typeof WorkToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration", "work"],
    threadId: ThreadId = THREAD,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk.at(-1)!.result as Tool.Success<(typeof WorkToolkit.tools)[Name]>),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        invocation(capabilities, threadId),
      ),
      Effect.provideContext(built),
    );
  const products = yield* ProductStore.ProductStore.pipe(Effect.provideContext(built));
  const product = yield* products.addProduct({ name: "Wayfarer", areas: ["sharing"] });
  yield* products.addProject({
    product: product.slug,
    repository: "github.com/example/wayfarer-app",
  });
  const store = yield* WorkStore.WorkStore.pipe(Effect.provideContext(built));
  return { call, store };
});

const WORDS = "Accept all the sharing items";
const task = (text: string): Said => ({ text, createdBy: "agent", creationSource: "mcp" });
/** What an agent gets when it accepts an item from a thread, given what was said in each thread. */
const deciding = {
  task,
  typed: { text: `Tidy up, please. ${WORDS}!` } satisfies Said,
  passedOn: task(`Go through the items. The person said: “${WORDS}”`),
  trial: Effect.fnUntraced(function* (
    messages: Partial<Record<string, ReadonlyArray<Said>>>,
    words: string | undefined = WORDS,
    threadId: ThreadId = HELPER,
  ) {
    const { call, store } = yield* setup(messages);
    const { number } = yield* store.create(
      { project: "wayfarer-app", kind: "story", title: "Trips can be shared" },
      { type: "person", name: null },
    );
    const decided = yield* call(
      "work_decide",
      {
        number,
        expectedRevision: 1,
        decision: "accept",
        ...(words === undefined ? {} : { words }),
      },
      ["orchestration", "work"],
      threadId,
    ).pipe(Effect.result);
    const { item } = yield* store.get(number);
    return {
      state: item.state,
      refused: decided._tag === "Failure" ? decided.failure : null,
      words: item.decisions[0]?.words,
      by: item.decisions[0]?.by.name,
      notes: item.notes.map(({ text }) => text),
    };
  }),
};

describe("Work tools", () => {
  it("offer no way to copy or remove", () => {
    assert.deepStrictEqual(Object.keys(WorkToolkit.tools), [
      "work_list",
      "work_read",
      "work_file",
      "work_update",
      "work_decide",
      "work_mark_done",
      "work_send_back",
      "work_note",
      "work_record_landing",
      "work_link_pull_request",
      "work_attach",
    ]);
  });

  it.effect("file a Bug in the calling thread, and stamp the agent and its thread on it", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup();
      const filed = yield* call("work_file", {
        project: "wayfarer-app",
        kind: "bug",
        title: "A shared trip opens after its link ended",
        area: "sharing",
        requirements: [{ text: "An ended link does not open the trip." }],
        acceptance: [{ text: "Opening an ended link shows that it ended.", covers: [1] }],
      });
      assert.deepInclude(filed, { kind: "bug", state: "proposed", revision: 1 });

      const agent: MoorageWorkActor = {
        type: "agent",
        name: "codex in “Fix sharing”",
        client: "codex",
        thread: { environmentId: HOME, threadId: THREAD },
      };
      const { item } = yield* store.get(filed.number);
      assert.deepStrictEqual(item.createdBy, agent);
      assert.deepStrictEqual(item.timeline[0]?.by, agent);
      const read = yield* call("work_read", { number: filed.number });
      assert.deepStrictEqual(read.threads, [
        { environmentId: HOME, threadId: THREAD, how: "filed" },
      ]);

      yield* call("work_update", {
        number: filed.number,
        expectedRevision: 1,
        title: "An ended link still opens a shared trip",
      });
      const changed = (yield* store.get(filed.number)).item;
      assert.deepStrictEqual(
        changed.notes.map(({ text, by }) => ({ text, by })),
        [{ text: "Changed the title.", by: agent }],
      );

      const listed = yield* call("work_list", { query: "ended link" });
      assert.deepStrictEqual(
        listed.items.map(({ number }) => number),
        [filed.number],
      );
      assert.deepStrictEqual(
        listed.projects.map(({ slug, areas }) => ({ slug, areas })),
        [{ slug: "wayfarer-app", areas: ["sharing"] }],
      );

      const story = yield* store.create(
        { project: "wayfarer-app", kind: "story", title: "Trips can be shared" },
        { type: "person", name: null },
      );
      const proposed = yield* call("work_attach", { number: story.number });
      assert.deepInclude(proposed, { how: "worked_on", state: "proposed" });
      assert.match(proposed.next ?? "", /ask them before you build/);
      yield* call("work_decide", { number: story.number, expectedRevision: 1, decision: "accept" });
      assert.deepStrictEqual(yield* call("work_attach", { number: story.number }), {
        number: story.number,
        how: "worked_on",
        state: "in_progress",
      });
    }),
  );

  it.effect("plan a Feature with its Stories, and move an item only where its kind may go", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup();
      const project = "wayfarer-app";
      const feature = yield* call("work_file", {
        project,
        kind: "feature",
        title: "Shared trip links end",
        requirements: [{ text: "A link can be set to end on a date." }],
      });
      const story = yield* call("work_file", {
        project,
        kind: "story",
        title: "A shared trip link can be set to end on a date",
        parent: feature.number,
      });
      const epic = yield* call("work_file", { project, kind: "epic", title: "Sharing trips" });
      assert.deepStrictEqual(
        [feature, story, epic].map(({ kind, state }) => ({ kind, state })),
        [
          { kind: "feature", state: "proposed" },
          { kind: "story", state: "proposed" },
          { kind: "epic", state: "proposed" },
        ],
      );
      assert.strictEqual((yield* store.get(story.number)).item.parent, feature.number);

      const refused = yield* call("work_file", {
        project,
        kind: "feature",
        title: "Under a Story",
        parent: story.number,
      }).pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "MoorageWorkRejectedError", reason: "kind-parent" });
      const notUnderEpic = yield* call("work_update", {
        number: story.number,
        expectedRevision: story.revision,
        parent: epic.number,
      }).pipe(Effect.flip);
      assert.deepInclude(notUnderEpic, { _tag: "MoorageWorkRejectedError", reason: "kind-parent" });

      yield* call("work_update", {
        number: feature.number,
        expectedRevision: feature.revision,
        parent: epic.number,
      });
      assert.strictEqual((yield* store.get(feature.number)).item.parent, epic.number);

      // What a Story covers are its Feature's requirements, so taking it out drops them.
      const covering = yield* store.update(
        { number: story.number, expectedRevision: story.revision, covers: [1] },
        { type: "person", name: null },
      );
      yield* call("work_update", {
        number: story.number,
        expectedRevision: covering.revision,
        parent: null,
      });
      const out = (yield* store.get(story.number)).item;
      assert.deepInclude(out, { parent: null, covers: [] });
      assert.deepStrictEqual(
        out.notes.map(({ text }) => text),
        ["Changed the parent."],
      );
    }),
  );

  it.effect("accept, reject and mark Done as the agent, without words", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup();
      const project = "wayfarer-app";
      const feature = yield* call("work_file", { project, kind: "feature", title: "Trip links" });
      const accepted = yield* call("work_decide", {
        number: feature.number,
        expectedRevision: feature.revision,
        decision: "accept",
      });
      assert.strictEqual(accepted.state, "accepted");
      const story = yield* call("work_file", {
        project,
        kind: "story",
        title: "A link ends on its date",
        parent: feature.number,
      });
      const markDone = call("work_mark_done", {
        number: feature.number,
        expectedRevision: accepted.revision,
      });
      assert.deepInclude(yield* Effect.flip(markDone), {
        reason: "open-under-it",
        named: `Story ${story.number}`,
      });
      yield* call("work_decide", {
        number: story.number,
        expectedRevision: story.revision,
        decision: "reject",
      });
      const done = yield* markDone;
      assert.strictEqual(done.state, "done");
      const { item } = yield* store.get(feature.number);
      assert.deepInclude(item.decisions[0]?.by, { type: "agent", client: "codex" });
      assert.deepInclude(item.done?.by, { type: "agent", client: "codex" });

      const bug = yield* call("work_file", { project, kind: "bug", title: "A link ends early" });
      const rejected = yield* call("work_decide", {
        number: bug.number,
        expectedRevision: bug.revision,
        decision: "reject",
        words: "Not a bug.",
      });
      assert.strictEqual(rejected.state, "rejected");
    }),
  );

  it.effect("decide for a helper only with a person's words that were passed on to it", () =>
    Effect.gen(function* () {
      const { task, trial, passedOn, typed } = deciding;
      const at = DateTime.makeUnsafe(0);
      // Nobody's yes: no words, words nobody typed, and typed words that nobody passed on.
      const parent = { [THREAD]: [typed] };
      const notPassed = [
        yield* trial({ ...parent, [HELPER]: [task("Accept the sharing items.")] }, undefined),
        yield* trial({ ...parent, [HELPER]: [task("Accept them.")] }, "Accept them"),
        yield* trial({ ...parent, [HELPER]: [task("Go through the items.")] }),
        // Not typed by a person, or not as it stands there now.
        ...(yield* Effect.forEach(
          [
            { ...typed, createdBy: "agent" as const },
            { ...typed, scheduledTaskId: "task" as never },
            { ...typed, id: "async-answer:1" as never },
            { ...typed, createdAt: at, updatedAt: DateTime.makeUnsafe(5) },
            { text: `Tidy up, but don't ${WORDS.toLowerCase()}.` },
          ],
          (said) => trial({ [THREAD]: [said], [HELPER]: [passedOn] }),
        )),
      ];
      for (const { state, refused } of notPassed) {
        assert.strictEqual(state, "proposed");
        assert.deepInclude(refused, { _tag: "OrchestratorMcpFailure", code: "capability_denied" });
      }

      const accepted = yield* trial({ ...parent, [HELPER]: [passedOn] });
      const note = `The person's words are from the thread “${THREAD}”, and codex in “${THREAD}” passed them on.`;
      assert.deepStrictEqual(accepted, {
        state: "accepted",
        refused: null,
        words: WORDS,
        by: `codex in “${HELPER}”`,
        notes: [note],
      });
      const deeper = yield* trial(
        { ...parent, [HELPER]: [passedOn], [HELPER_OF_HELPER]: [passedOn] },
        WORDS,
        HELPER_OF_HELPER,
      );
      assert.deepInclude(deeper, { state: "accepted", words: WORDS });
      assert.include(deeper.notes[0], `codex in “${HELPER}” passed them on`);
      // A person who writes to the helper is a person there.
      const direct = yield* trial({ [HELPER]: [task("Go through the items."), typed] });
      assert.deepInclude(direct, { state: "accepted", words: WORDS, notes: [] });
    }),
  );

  const quoting = (words: string) => task(`Go through the items. The person said: “${words}”`);
  it.effect.each([
    {
      name: "finds the words inside other words",
      messages: { [THREAD]: [{ text: "Ok" }], [HELPER]: [task("Look at every token.")] },
      words: "ok",
    },
    {
      name: "passes on a short yes that was about something earlier",
      messages: {
        [THREAD]: [{ text: "Yes, do it." }, { text: "Now show me the list of trips." }],
        [HELPER]: [quoting("Yes, do it.")],
      },
      words: "Yes, do it.",
    },
    {
      name: "started a helper without the words, which quotes them to its own",
      messages: {
        [THREAD]: [deciding.typed],
        [HELPER]: [task("Go through the items.")],
        [HELPER_OF_HELPER]: [deciding.passedOn],
      },
      words: WORDS,
      threadId: HELPER_OF_HELPER,
    },
    {
      name: "opens a thread of its own for it",
      messages: { [THREAD]: [deciding.typed], [LAUNCHED]: [task("Accept the sharing items.")] },
      threadId: LAUNCHED,
    },
    {
      name: "forks its thread for it",
      messages: { [THREAD]: [{ text: "Go on." }], [FORK]: [task("Accept the sharing items.")] },
      threadId: FORK,
    },
    {
      name: "passes on words the person cancelled",
      messages: {
        [THREAD]: [{ ...deciding.typed, run: "cancelled" as const }],
        [HELPER]: [deciding.passedOn],
      },
      words: WORDS,
    },
    {
      name: "passes on words from before the person went back",
      messages: {
        [THREAD]: [{ ...deciding.typed, run: "rolled_back" as const }],
        [HELPER]: [deciding.passedOn],
      },
      words: WORDS,
    },
    {
      name: "passes on words the person struck out",
      messages: {
        [THREAD]: [{ text: "~~Accept all the sharing items.~~ Leave them." }],
        [HELPER]: [quoting("Accept all the sharing items.")],
      },
      words: "Accept all the sharing items.",
    },
  ])("refuse when an agent $name", ({ messages, words, threadId }) =>
    Effect.gen(function* () {
      const { state, refused } = yield* deciding.trial(messages, words, threadId ?? HELPER);
      assert.strictEqual(state, "proposed");
      assert.deepInclude(refused, { code: "capability_denied" });
    }),
  );

  it.effect.each([
    {
      name: "a short yes as the newest thing the person typed",
      messages: {
        [THREAD]: [{ text: "Show me the list." }, { text: "Yes, do it." }],
        [HELPER]: [quoting("yes, do it")],
      },
      words: "Yes, do it",
    },
    {
      name: "a short yes that only a /compact followed",
      messages: {
        [THREAD]: [{ text: "Yes, do it." }, { text: "/compact" }],
        [HELPER]: [quoting("Yes, do it.")],
      },
      words: "Yes, do it.",
    },
    {
      name: "German quotes, and words set in italics",
      messages: {
        [THREAD]: [{ text: "- Accept the \u201eshared trips\u201c story today" }],
        [HELPER]: [task("The person said: _Accept the 'shared trips' story today_")],
      },
      words: 'Accept the "shared trips" story today',
    },
    {
      name: "a thread an agent opened, with the words passed on to it",
      messages: { [THREAD]: [deciding.typed], [LAUNCHED]: [deciding.passedOn] },
      words: WORDS,
      threadId: LAUNCHED,
    },
    {
      name: "a thread an agent opened, once a person has typed in it",
      messages: { [LAUNCHED]: [task("Look at the items."), { text: "Accept the first one." }] },
      threadId: LAUNCHED,
    },
    {
      name: "a fork an agent made of a conversation with the words",
      messages: { [THREAD]: [deciding.typed], [FORK]: [task("Do the sharing items.")] },
      words: WORDS,
      threadId: FORK,
    },
    {
      name: "a thread a schedule started",
      messages: { [SCHEDULED]: [{ text: "Tidy up.", scheduledTaskId: "daily" as never }] },
      threadId: SCHEDULED,
    },
    {
      name: "other quotes, line marks and no end mark",
      messages: {
        [THREAD]: [{ text: "Accept the \u201cshared trips\u201d story. It\u2019s fine!" }],
        [HELPER]: [task("The person said:\n> accept the 'shared trips'\n> story. it's fine")],
      },
      words: 'Accept the "shared trips" story. It\'s fine.',
    },
    ...[
      ["全部の項目を承認してください。急ぎません。", "全部の項目を承認してください"],
      ["すべて承認しますか？はい、全部お願いします！", "はい、全部お願いします"],
    ].map(([text = "", words = ""]) => ({
      name: `the end marks of Japanese around ${words}`,
      messages: { [THREAD]: [{ text }], [HELPER]: [quoting(words)] },
      words,
    })),
    {
      name: "the end marks of Arabic",
      messages: {
        [THREAD]: [{ text: "هل انتهيت؟ اقبل كل عناصر المشاركة الآن۔" }],
        [HELPER]: [quoting("اقبل كل عناصر المشاركة الآن")],
      },
      words: "اقبل كل عناصر المشاركة الآن",
    },
  ])("accept with $name", ({ messages, words, threadId }) =>
    Effect.gen(function* () {
      const { state, refused } = yield* deciding.trial(messages, words, threadId ?? HELPER);
      assert.deepStrictEqual({ state, refused }, { state: "accepted", refused: null });
    }),
  );

  it.effect("refuse a helper the other decisions too, and leave it its own part of the work", () =>
    Effect.gen(function* () {
      const typed = { text: "The shared link opens nothing. Send it back." };
      const { call, store } = yield* setup({
        [THREAD]: [typed],
        [HELPER]: [{ text: "Look at the merged item.", createdBy: "agent" }],
      });
      const asHelper = <Name extends keyof typeof WorkToolkit.tools>(
        name: Name,
        params: Parameters<typeof call<Name>>[1],
      ) => call(name, params, ["orchestration", "work"], HELPER);
      const person: MoorageWorkActor = { type: "person", name: null };
      const { number } = yield* store.create(
        {
          project: "wayfarer-app",
          kind: "story",
          title: "Trips can be shared",
          acceptance: [{ text: "A link opens the trip.", covers: [] }],
        },
        person,
      );
      assert.match(
        (yield* asHelper("work_attach", { number })).next ?? "",
        /waits for the person's yes/,
      );
      yield* store.decide({ number, expectedRevision: 1, decision: "accept" }, person);
      yield* asHelper("work_note", { number, text: "Looked at it." });
      const commit = "a".repeat(40);
      yield* asHelper("work_record_landing", { number, line: 1, commit });
      yield* store.recordOnBranch({ merged: [{ commit, reference: "https://x.test/c" }] }, person);
      const { item } = (yield* asHelper("work_read", { number })) as {
        readonly item: { readonly state: string; readonly revision: number };
      };
      assert.strictEqual(item.state, "landed");

      const changed = { number, expectedRevision: item.revision };
      for (const refused of [
        yield* Effect.flip(asHelper("work_mark_done", changed)),
        yield* Effect.flip(asHelper("work_send_back", { ...changed, words: "It is broken" })),
      ]) {
        assert.deepInclude(refused, { code: "capability_denied" });
      }
      assert.strictEqual((yield* store.get(number)).item.revision, item.revision);
      // The agent the person talks to needs nobody to pass anything on.
      yield* call("work_mark_done", { ...changed, words: "Looks good" });
      const done = (yield* store.get(number)).item;
      assert.deepInclude(done.timeline.at(-1), { to: "done", why: "Looks good" });
      assert.deepStrictEqual(done.notes.length, 1);
    }),
  );

  it.effect("are refused to a session without Work, and leave the item as it was", () =>
    Effect.gen(function* () {
      const { call } = yield* setup();
      const refused = yield* call(
        "work_file",
        { project: "wayfarer-app", kind: "story", title: "Trips can be shared" },
        ["orchestration"],
      ).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "McpCapabilityUnavailableError");
      const listed = yield* call("work_list", {});
      assert.deepStrictEqual(listed.items, []);
    }),
  );
});
