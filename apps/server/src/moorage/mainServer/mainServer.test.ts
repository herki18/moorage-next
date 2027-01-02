import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadShell, liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectStoreV2 from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as InstructionsHandlers from "../instructions/agent/handlers.ts";
import { InstructionsToolkit } from "../instructions/agent/tools.ts";
import * as ThreadInstructions from "../instructions/ThreadInstructions.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as InstructionStore from "../products/InstructionStore.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillHandlers from "../skills/agent/handlers.ts";
import { MoorageSkillsToolkit } from "../skills/agent/tools.ts";
import * as PersonWords from "../skills/PersonWords.ts";
import * as SkillsDatabase from "../skills/SkillsDatabase.ts";
import { layerSource } from "../skills/skillCopy.ts";
import * as SkillMaterializer from "../skills/SkillMaterializer.ts";
import * as SkillStore from "../skills/SkillStore.ts";
import * as ThreadSkills from "../skills/ThreadSkills.ts";
import * as WorkHandlers from "../work/agent/handlers.ts";
import { WorkToolkit } from "../work/agent/tools.ts";
import * as WorkDatabase from "../work/WorkDatabase.ts";
import * as WorkStore from "../work/WorkStore.ts";
import * as AnsweredRequests from "./AnsweredRequests.ts";
import * as MainServerHandlers from "./handlers.ts";
import { MainServerAnswer } from "./Served.ts";
import * as MainServerChoice from "./MainServerChoice.ts";
import { layerChoiceIn, layerStartsAs } from "./MainServerChoice.testkit.ts";
import { MainServerToolkit } from "./tools.ts";

const main = descriptorOf("environment-linux", "Linux", {
  moorageProducts: true,
  moorageMainServer: true,
});
const laptop = descriptorOf("environment-laptop", "Laptop", { moorageMainServer: true });
const THREAD = ThreadId.make("Fix sharing");
/** Another agent on the laptop started it. */
const HELPER = ThreadId.make("Tidy up");
const PROJECT = "wayfarer-app";

const keeps = layerStartsAs;
const layerPlatform = ServerConfig.layerTest(process.cwd(), { prefix: "moorage-main-" }).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
);

const layerStores = Layer.mergeAll(
  WorkStore.layer.pipe(Layer.provide(WorkDatabase.layerMemory)),
  SkillStore.layer.pipe(Layer.provide(SkillsDatabase.layerMemory)),
  InstructionStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory)),
  AnsweredRequests.layer.pipe(Layer.provide(MoorageDatabase.layerMemory)),
).pipe(
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provideMerge(layerPlatform),
  Layer.fresh,
);

/** The main server on a real socket, with a Project to file under. */
const startMain = Effect.fnUntraced(function* (older = false) {
  const stores = yield* Layer.build(layerStores);
  const products = Context.get(stores, ProductStore.ProductStore);
  yield* addProject(products);
  const layerTools = McpHttpServer.toolkitRegistration(
    MainServerToolkit,
    MainServerHandlers.layer,
  ).pipe(
    Layer.provide(Layer.succeedContext(stores)),
    Layer.provide(liveThreadsLayer),
    Layer.provide(keeps(true)),
  );
  const peer = yield* servePeer(
    older ? descriptorOf("environment-linux", "Linux", { moorageProducts: true }) : main,
    older ? Layer.empty : layerTools,
  );
  return {
    peer,
    items: Context.get(stores, WorkStore.WorkStore),
    skillStore: Context.get(stores, SkillStore.SkillStore),
    instructionStore: Context.get(stores, InstructionStore.InstructionStore),
  };
});
type Main = Effect.Success<ReturnType<typeof startMain>>;

const typed = (text: string): OrchestrationV2Command => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId: CommandId.make(`command:${text}`),
  threadId: THREAD,
  messageId: MessageId.make(`message:${text}`),
  text,
  attachments: [],
  dispatchMode: { type: "start_immediately" },
});

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) => {
    const shellOf = (threadId: ThreadId) => ({
      ...liveThreadShell(threadId),
      ...(threadId === HELPER
        ? {
            lineage: {
              rootThreadId: THREAD,
              parentThreadId: THREAD,
              relationshipToParent: "subagent" as const,
            },
          }
        : {}),
    });
    const said = (threadId: ThreadId) => (threadId === THREAD ? ["Accept the sharing item"] : []);
    return ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (threadId) => Effect.succeed(shellOf(threadId)),
      getThreadRecords: ((threadId: ThreadId) =>
        Effect.succeed({
          thread: shellOf(threadId),
          runs: [],
          messages: [
            ...said(threadId).map((text) => ({ text, createdBy: "user" })),
            { text: "The person said: “Accept the sharing item”", createdBy: "agent" },
          ].map((message, index) => ({
            id: `message:${threadId}:${index}`,
            runId: null,
            role: "user",
            createdAt: DateTime.makeUnsafe(index),
            updatedAt: DateTime.makeUnsafe(index),
            ...message,
          })),
        })) as unknown as typeof real.getThreadRecords,
    });
  }),
).pipe(Layer.provide(liveThreadsLayer));

/** The laptop's threads work in the Project's repository. */
const layerThreadFolders = Layer.mergeAll(
  Layer.succeed(ThreadInstructions.ThreadInstructions, {
    repositoriesOf: () => Effect.succeed(["github.com/example/wayfarer-app"]),
  } as unknown as ThreadInstructions.ThreadInstructions["Service"]),
  Layer.succeed(ProjectStoreV2.ProjectStoreV2, {
    get: () => Effect.succeedNone,
  } as unknown as ProjectStoreV2.ProjectStoreV2["Service"]),
  Layer.succeed(WorkspaceFolders.WorkspaceFolders, {
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
  } as unknown as WorkspaceFolders.WorkspaceFolders["Service"]),
);

/** As if the main server had sent its copies here once. */
const layerReceived = ReceivedCopies.layer.pipe(
  Layer.provideMerge(layerChoiceIn(false, laptop.environmentId)),
  Layer.provide(
    Layer.effectDiscard(
      Effect.flatMap(
        MoorageDatabase.MoorageDatabase,
        ({ sql }) =>
          sql`
            INSERT INTO main_server (one, id, environment_id, label, session_id)
            VALUES (1, 'job', ${main.environmentId}, ${main.label}, 'link')
          `,
      ),
    ).pipe(Layer.provideMerge(MoorageDatabase.layerMemory)),
  ),
  Layer.provide(layerEnvironmentAuth("moorage-main-received-")),
  Layer.fresh,
);

const addProject = Effect.fnUntraced(function* (products: ProductStore.ProductStore["Service"]) {
  const { slug } = yield* products.addProduct({ name: "Wayfarer" });
  yield* products.addProject({ product: slug, repository: "github.com/example/wayfarer-app" });
});

/**
 * A computer that asks the main server, with the tools its agents have. Every server has stores of
 * its own; the test that looks at them gives them, as they are not used while it asks.
 */
const startLaptop = Effect.fnUntraced(function* (
  own: Layer.Layer<InstructionStore.InstructionStore> | Layer.Layer<never> = Layer.empty,
) {
  /** How many replies to what an agent asks get lost on the way back. */
  const losing = yield* Ref.make(0);
  const lossy = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.transform((effect, request) =>
        Effect.gen(function* () {
          const response = yield* effect;
          // Only a tool's own request names its thread.
          if (request.headers[McpInvocationContext.SENDER_THREAD_HEADER] === undefined)
            return response;
          const left = yield* Ref.getAndUpdate(losing, (count) => Math.max(0, count - 1));
          if (left === 0) return response;
          yield* response.text.pipe(Effect.ignore);
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: "reset" }),
          });
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
  const linking = yield* Layer.build(
    layerLinkingEnvironment(laptop, undefined, undefined, undefined, lossy),
  );
  const services = yield* Layer.build(
    Layer.mergeAll(
      McpToolAccess.HandlersLayer.layer(WorkHandlers.layer),
      McpToolAccess.HandlersLayer.layer(SkillHandlers.layer),
      McpToolAccess.HandlersLayer.layer(InstructionsHandlers.layer),
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          SkillMaterializer.layer.pipe(
            Layer.provide(layerSource),
            Layer.provideMerge(layerReceived),
            Layer.provide(layerPlatform),
          ),
          Layer.succeed(ThreadSkills.ThreadSkills, {
            resolve: () => Effect.succeed(null),
            outOfDate: () => Effect.succeed({ ended: false, changed: [] }),
            received: () => Effect.void,
            forThread: () =>
              Effect.succeed({
                kept: true,
                projects: [PROJECT],
                setDigest: null,
                skills: [],
                given: null,
                copy: null,
              }),
          }),
          layerThreadFolders,
          PersonWords.layer,
          layerThreads,
          layerPlatform,
          Layer.succeedContext(linking),
          keeps(false),
          own,
        ),
      ),
    ),
  );
  const invocation = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: "provider-session-1",
    thread: {
      threadId,
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration", "work", "skills", "skills-propose"]),
    issuedAt: 1,
  });
  const work = yield* WorkToolkit.pipe(Effect.provideContext(services));
  const skills = yield* MoorageSkillsToolkit.pipe(Effect.provideContext(services));
  const instructions = yield* InstructionsToolkit.pipe(Effect.provideContext(services));
  const asAgent =
    (threadId: ThreadId) =>
    <A, E, R>(call: Effect.Effect<A, E, R>) =>
      call.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(threadId)),
        Effect.provideContext(services),
      );
  const links = Context.get(linking, PeerLinks.PeerLinks);
  return {
    expireLinks: Context.get(
      linking,
      SqlClient.SqlClient,
    )`UPDATE peer_environment_links SET expires_at = linked_at`,
    links,
    peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
    losing,
    hear: Context.get(services, PersonWords.PersonWords).hear,
    choice: Context.get(services, MainServerChoice.MainServerChoice),
    link: ({ peer }: Main, access: AuthMcpClientAccess = "full-access") =>
      linkTo(links, peer, access),
    work: <Name extends keyof typeof WorkToolkit.tools>(
      name: Name,
      params: Parameters<typeof work.handle<Name>>[1],
      threadId = THREAD,
    ) =>
      work.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof WorkToolkit.tools)[Name]>,
        ),
        asAgent(threadId),
      ),
    skill: <Name extends keyof typeof MoorageSkillsToolkit.tools>(
      name: Name,
      params: Parameters<typeof skills.handle<Name>>[1],
      threadId = THREAD,
    ) =>
      skills.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) =>
            chunk.at(-1)!.result as Tool.Success<(typeof MoorageSkillsToolkit.tools)[Name]>,
        ),
        asAgent(threadId),
      ),
    instruct: <Name extends keyof typeof InstructionsToolkit.tools>(
      name: Name,
      params: Parameters<typeof instructions.handle<Name>>[1],
      threadId = THREAD,
    ) =>
      instructions.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof InstructionsToolkit.tools)[Name]>,
        ),
        asAgent(threadId),
      ),
  };
});

const both = Effect.gen(function* () {
  const here = yield* startMain();
  const there = yield* startLaptop();
  yield* there.link(here);
  return { ...here, ...there };
});

const story = { project: PROJECT, kind: "story", title: "Trips can be shared" } as const;
const ACCEPTED = "Accept the sharing item";
const skillMd = "---\nname: smoke\ndescription: How to smoke test\n---\n\nAsk first.\n";

const run = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.scoped(test).pipe(Effect.provide(NodeHttpServer.layerTest));

it.live(
  "files and accepts an item from a linked computer, as the agent and thread it came from",
  () =>
    run(
      Effect.gen(function* () {
        const { items, work } = yield* both;
        const filed = yield* work("work_file", story);
        const agent = {
          type: "agent",
          name: "codex in “Fix sharing”",
          client: "codex",
          thread: { environmentId: laptop.environmentId, threadId: THREAD },
        };
        const { item } = yield* items.get(filed.number);
        assert.deepStrictEqual(item.createdBy as unknown, agent);
        const read = yield* work("work_read", { number: filed.number });
        assert.deepStrictEqual(read.threads, [
          { environmentId: laptop.environmentId, threadId: THREAD, how: "filed" },
        ]);
        assert.deepStrictEqual(read.item, item);
        assert.match((yield* work("work_attach", { number: filed.number })).next ?? "", /ask them/);

        // A helper has no yes of its own: only the person's, typed on this computer, counts.
        const decide = { number: filed.number, expectedRevision: 1, decision: "accept" } as const;
        const refused = yield* work(
          "work_decide",
          { ...decide, words: "Accept it all" },
          HELPER,
        ).pipe(Effect.flip);
        assert.deepInclude(refused, { code: "capability_denied" });
        assert.strictEqual((yield* items.get(filed.number)).item.state, "proposed");
        yield* work("work_decide", { ...decide, words: ACCEPTED }, HELPER);
        const accepted = (yield* items.get(filed.number)).item;
        assert.deepInclude(accepted.decisions[0], { status: "accepted", words: ACCEPTED });
        assert.match(accepted.notes[0]!.text, /thread “Fix sharing”/);

        // The store's own errors arrive as they are.
        const late = yield* work("work_update", { ...decide, title: "Later" }).pipe(Effect.flip);
        assert.strictEqual(late._tag, "MoorageWorkChangedError");
      }),
    ),
);

it.effect("publishes a skill only after a yes typed on the computer that suggested it", () =>
  run(
    Effect.gen(function* () {
      const { hear, skill, skillStore } = yield* both;
      yield* hear(typed("Yes, publish it"));
      yield* TestClock.adjust("1 second");
      const { proposalId } = yield* skill("skill_propose", {
        name: "smoke",
        changes: [{ path: "SKILL.md", text: skillMd }],
      });
      const decide = (threadId = THREAD) =>
        skill(
          "skill_decide",
          { proposalId, decision: "publish", words: "Yes, publish it" },
          threadId,
        );
      assert.match((yield* decide().pipe(Effect.flip)).message, /has not typed that sentence/);
      yield* TestClock.adjust("1 second");
      yield* hear(typed("Yes, publish it"));
      assert.match((yield* decide(HELPER).pipe(Effect.flip)).message, /Another thread/);
      assert.deepInclude(yield* decide(), { status: "published", rev: 1 });
      assert.deepStrictEqual((yield* skillStore.get("smoke")).revisions[0]!.reviewedBy, {
        type: "person",
        name: null,
        thread: { environmentId: laptop.environmentId, threadId: THREAD },
      });
      const read = yield* skill("skill_read", { name: "smoke", rev: 1, path: "SKILL.md" });
      assert.deepInclude(read, { text: skillMd });

      // A version its copy lacks is put on disk whole, with what is not text.
      const picture = new Uint8Array([137, 80, 78, 71, 0, 255]);
      yield* skillStore.publish(
        {
          name: "smoke",
          expectedHeadRev: 1,
          changes: [{ path: "logo.png", data: picture }],
        },
        { type: "person", name: null },
      );
      const pictured = yield* skill("skill_read", { name: "smoke", rev: 2 });
      const fileSystem = yield* FileSystem.FileSystem;
      const folder = "folder" in pictured ? (pictured.folder ?? "") : "";
      assert.deepStrictEqual(yield* fileSystem.readFile(`${folder}/logo.png`), picture);
      // Read-only folders would stop the test's temporary folder from being removed.
      yield* fileSystem.chmod(folder, 0o755);

      // A script still needs a click, whatever was typed.
      const risky = yield* skill("skill_propose", {
        name: "smoke",
        baseRevision: 2,
        changes: [{ path: "run.sh", text: "#!/bin/sh\nrm x\n", executable: true }],
      });
      yield* TestClock.adjust("1 second");
      yield* hear(typed("Do publish it"));
      const clicked = yield* skill("skill_decide", {
        proposalId: risky.proposalId,
        decision: "publish",
        words: "Do publish it",
      }).pipe(Effect.flip);
      assert.match(clicked.message, /only the person can publish it/);
    }),
  ),
);

it.effect(
  "approves instructions only after a yes typed where they were suggested, to that text",
  () =>
    run(
      Effect.gen(function* () {
        const { hear, instruct, instructionStore: store } = yield* both;
        const app = { kind: "project", slug: PROJECT } as const;
        const later = TestClock.adjust("1 second");
        const say = (text: string) => later.pipe(Effect.andThen(hear(typed(text))));
        const suggest = (text: string, version = 0) =>
          later.pipe(
            Effect.andThen(
              instruct("instructions_suggest", { ...app, version, text, reason: "Asked for." }),
            ),
          );
        const decide = (
          words: string,
          decision: "approve" | "reject" = "approve",
          thread = THREAD,
        ) => instruct("instructions_decide", { ...app, decision, words }, thread);
        const refusal = (...input: Parameters<typeof decide>) =>
          Effect.map(Effect.flip(decide(...input)), ({ message }) => message);
        const inUse = Effect.map(store.get(app), ({ text, version }) => [version, text]);

        yield* say("Yes, approve it");
        assert.match((yield* suggest("Tabs.")).message, /pass that on with instructions_decide/);
        assert.match(yield* refusal("Yes, approve it"), /has not typed that sentence/);
        yield* say("Yes, approve it");
        assert.match(yield* refusal("Yes, approve it", "approve", HELPER), /no suggestion for/);
        // Their yes was to another text.
        yield* suggest("Spaces.");
        assert.match(yield* refusal("Yes, approve it"), /has not typed that sentence/);
        assert.deepEqual(yield* inUse, [0, ""]);
        yield* say("yes");
        assert.match((yield* decide("yes")).message, /^Approved as version 1\./);
        assert.deepEqual(yield* inUse, [1, "Spaces."]);

        // The person wrote their own text since.
        yield* suggest("Dots.", 1);
        yield* store.save(
          { owner: app, text: "Mine.", expectedVersion: 1 },
          { type: "person", name: null },
        );
        yield* say("Do it");
        assert.match(yield* refusal("Do it"), /at version 2 now/);
        // What a chat can't show needs a click, whatever was typed.
        assert.match((yield* suggest("Dots.\u200B", 2)).message, /only the person can approve it/);
        yield* say("Do it");
        assert.match(yield* refusal("Do it"), /only the person can approve it/);
        yield* decide("Do it", "reject");
        assert.deepInclude(yield* store.get(app), { text: "Mine.", suggestions: [] });
      }),
    ),
);

it.effect("decides on instructions in the lists that are in use, also when that changes", () =>
  run(
    Effect.gen(function* () {
      const own = yield* Layer.build(layerStores);
      yield* addProject(Context.get(own, ProductStore.ProductStore));
      const ownStore = Context.get(own, InstructionStore.InstructionStore);
      const here = yield* startMain();
      const there = yield* startLaptop(Layer.succeed(InstructionStore.InstructionStore, ownStore));
      yield* there.link(here);
      const app = { kind: "project", slug: PROJECT } as const;
      const suggest = (text: string) =>
        TestClock.adjust("1 second").pipe(
          Effect.andThen(
            there.instruct("instructions_suggest", {
              ...app,
              version: 0,
              text,
              reason: "Asked for.",
            }),
          ),
        );
      const sayYes = TestClock.adjust("1 second").pipe(Effect.andThen(there.hear(typed("yes"))));
      const approve = there.instruct("instructions_decide", {
        ...app,
        decision: "approve",
        words: "yes",
      });
      const inUse = (store: typeof ownStore) => Effect.map(store.get(app), ({ text }) => text);

      // From when it was a main server itself. Its thread's yes must not reach what is not used.
      yield* there.choice.take({ id: "own" });
      yield* suggest("Tabs.");
      yield* there.choice.follow(
        {
          id: "job",
          environmentId: main.environmentId,
          label: main.label,
          chosenAt: 0,
          over: [],
          sessionId: "link",
        },
        "own",
      );
      yield* sayYes;
      assert.match((yield* Effect.flip(approve)).message, /no suggestion for/);

      yield* suggest("Spaces.");
      yield* sayYes;
      assert.match((yield* approve).message, /^Approved as version 1\./);
      assert.deepEqual(
        [yield* inUse(here.instructionStore), yield* inUse(ownStore)],
        ["Spaces.", ""],
      );

      // The main one again, its own suggestion still waits and can be decided on.
      yield* there.choice.take({ id: "own" });
      yield* sayYes;
      yield* approve;
      assert.deepEqual(
        [yield* inUse(here.instructionStore), yield* inUse(ownStore)],
        ["Spaces.", "Tabs."],
      );
    }),
  ),
);

it.live("saves a change once when its replies are lost, and says so when none arrives", () =>
  run(
    Effect.gen(function* () {
      const { items, losing, work } = yield* both;
      const count = Effect.map(items.list, ({ items: all }) => all.length);
      yield* Ref.set(losing, 2);
      const filed = yield* work("work_file", story);
      assert.strictEqual(filed.title, story.title);
      assert.strictEqual(yield* count, 1);

      yield* Ref.set(losing, 3);
      const lost = yield* work("work_note", { number: filed.number, text: "Checked." }).pipe(
        Effect.flip,
      );
      assert.match(
        lost.message,
        /^Linux, the main server .* may have been saved there\. Look before/,
      );
      assert.strictEqual((yield* items.get(filed.number)).item.notes.length, 1);
    }),
  ),
);

it.live("names the main server and what to do when it can't be used", () =>
  run(
    Effect.gen(function* () {
      const message = (there: Effect.Success<ReturnType<typeof startLaptop>>) =>
        Effect.map(there.work("work_file", story).pipe(Effect.flip), (error) => error.message);
      const here = yield* startMain();

      const unlinked = yield* startLaptop();
      assert.match(yield* message(unlinked), /no link to Linux, .*Carry on with your work/);
      const narrow = yield* startLaptop();
      yield* narrow.link(here, "auto");
      assert.match(yield* message(narrow), /linked to Linux, .* without full access/);

      const away = yield* startLaptop();
      yield* away.link(here);
      const expired = yield* startLaptop();
      yield* expired.link(here);
      yield* expired.expireLinks;
      assert.match(yield* message(expired), /^Linux, .*The link to Linux expired\..*Carry on/);
      yield* Ref.set(here.peer.descriptor, descriptorOf("environment-other", "Other"));
      assert.match(
        yield* message(away),
        /^Linux, .* did not answer\. .*Nothing was saved there\. Carry on/,
      );
      assert.deepStrictEqual((yield* here.items.list).items, []);
    }),
  ),
);

it.live("says which computer to update when the versions don't fit", () =>
  run(
    Effect.gen(function* () {
      const older = yield* startMain(true);
      const there = yield* startLaptop();
      yield* there.link(older);
      const refused = yield* there.work("work_list", {}).pipe(Effect.flip);
      assert.match(refused.message, /^Linux, .* too old .* update Linux\. /);
    }),
  ),
);

it.live("answers only a linked server with full access, for agents that are not its own", () =>
  run(
    Effect.gen(function* () {
      const here = yield* startMain();
      const ask = Effect.fnUntraced(function* (
        access: AuthMcpClientAccess,
        environmentId: EnvironmentId = laptop.environmentId,
        more: object = {},
        operation = "work_file",
      ) {
        const there = yield* startLaptop();
        yield* there.link(here, access);
        return yield* there.peers.call({
          environmentId: main.environmentId,
          tool: "moorage_main_server",
          arguments: {
            operation,
            requestId: `${access} ${environmentId}`,
            from: {
              type: "agent",
              name: null,
              thread: { environmentId, threadId: THREAD },
              ...more,
            },
            input: story,
          },
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: MainServerAnswer,
        });
      });
      for (const access of ["read-only", "auto"] as const)
        assert.match((yield* ask(access).pipe(Effect.flip)).message, /access/);
      assert.match(
        (yield* ask("full-access", main.environmentId).pipe(Effect.flip)).message,
        /does not run on the linked computer/,
      );
      yield* ask("full-access", laptop.environmentId, { type: "person" }).pipe(Effect.flip);
      assert.deepStrictEqual((yield* here.items.list).items, []);
      assert.deepInclude(yield* ask("full-access"), { outcome: "done" });
      assert.deepStrictEqual(yield* ask("full-access", laptop.environmentId, {}, "work_dream"), {
        outcome: "unknown",
      });

      // No agent here and no other client, whatever it says about itself.
      const services = yield* Layer.build(
        McpToolAccess.HandlersLayer.layer(MainServerHandlers.layer).pipe(
          Layer.provideMerge(Layer.mergeAll(layerThreads, layerPlatform, keeps(true))),
        ),
      );
      const toolkit = yield* MainServerToolkit.pipe(Effect.provideContext(services));
      const from = {
        type: "agent" as const,
        name: null,
        thread: { environmentId: laptop.environmentId, threadId: THREAD },
      };
      for (const caller of [
        {
          thread: {
            threadId: THREAD,
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
        },
        {
          thread: undefined,
          client: { sessionId: "client", label: "Outside", access: "full-access" as const },
        },
        {
          thread: undefined,
          client: {
            sessionId: "link",
            label: "Laptop",
            access: "full-access" as const,
            linked: true,
          },
          runtimeModeCeiling: "auto" as const,
        },
      ]) {
        const refused = yield* toolkit
          .handle("moorage_main_server", {
            operation: "work_file",
            requestId: "forged",
            from,
            input: story,
          })
          .pipe(
            Stream.unwrap,
            Stream.runDrain,
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: main.environmentId,
              requestNamespace: "forged",
              capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration", "work"]),
              issuedAt: 1,
              ...caller,
            }),
            Effect.provideContext(services),
            Effect.flip,
          );
        assert.match(
          refused.message,
          caller.client?.linked === true ? /without full access/ : /^Only a linked server may ask/,
        );
      }
    }),
  ),
);

it.effect("answers a request again after a restart, and never runs one that was cut off", () =>
  Effect.gen(function* () {
    const database = yield* Layer.build(MoorageDatabase.layerMemory);
    const started = Effect.map(
      Layer.build(
        Layer.fresh(AnsweredRequests.layer).pipe(Layer.provide(Layer.succeedContext(database))),
      ),
      Context.get(AnsweredRequests.AnsweredRequests),
    );
    let runs = 0;
    const save = Effect.sync((): MainServerAnswer => {
      runs += 1;
      return { outcome: "done", value: { number: runs } };
    });
    const first = yield* started;
    assert.deepStrictEqual(yield* first.once("one", save), {
      outcome: "done",
      value: { number: 1 },
    });
    yield* first.once("cut off", Effect.die("the server stopped")).pipe(Effect.exit);

    const second = yield* started;
    assert.deepStrictEqual(yield* second.once("one", save), {
      outcome: "done",
      value: { number: 1 },
    });
    assert.deepStrictEqual(yield* second.once("cut off", save), { outcome: "unsure" });
    assert.strictEqual(runs, 1);
  }).pipe(Effect.scoped),
);
