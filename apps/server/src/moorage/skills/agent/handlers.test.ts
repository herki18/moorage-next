import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillScope } from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ProductsDatabase from "../../products/ProductsDatabase.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as SkillMaterializer from "../SkillMaterializer.ts";
import * as SkillsDatabase from "../SkillsDatabase.ts";
import * as SkillSource from "../SkillSource.ts";
import * as SkillStore from "../SkillStore.ts";
import * as ThreadSkills from "../ThreadSkills.ts";
import { withSkillNote } from "../skillsText.ts";
import * as SkillHandlers from "./handlers.ts";
import { MoorageSkillsToolkit } from "./tools.ts";

const HOME = EnvironmentId.make("home");
const THREAD = ThreadId.make("Fix skills");
const OTHER_THREAD = ThreadId.make("Another thread");
const PERSON: MoorageWorkActor = { type: "person", name: null };
const REPOSITORY = "github.com/example/wayfarer-app";

const skillMd = (name: string, body = "Follow this.") =>
  `---\nname: ${name}\ndescription: What ${name} does\n---\n\n${body}\n`;

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  threadId: ThreadId,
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

interface CallOptions {
  readonly capabilities?: ReadonlyArray<McpInvocationContext.McpCapability>;
  readonly threadId?: ThreadId;
}

/** What the thread `Fix skills` holds in a test: its messages and its folder. */
const thread: {
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  folder: string | null;
} = { messages: [], folder: null };

const message = (
  text: string,
  at: number,
  from: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  createdBy: "user",
  creationSource: "web",
  id: MessageId.make(`message-${at}`),
  threadId: THREAD,
  runId: null,
  nodeId: null,
  role: "user",
  text,
  attachments: [],
  streaming: false,
  createdAt: DateTime.makeUnsafe(at),
  updatedAt: DateTime.makeUnsafe(at),
  ...from,
});

/** The real service, built once for the file, with the thread a test describes. */
const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (threadId) =>
        Effect.succeed({ ...liveThreadShell(threadId), worktreePath: thread.folder }),
      getThreadRecords: ((threadId) =>
        Effect.succeed({
          messages: threadId === THREAD ? thread.messages : [],
        })) as typeof real.getThreadRecords,
    }),
  ),
).pipe(Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "moorage-skills-tools" })));

/**
 * The tools on the server that keeps skills, for a thread in the Project `wayfarer-app`, and the same
 * tools on a computer that holds only a copy of what that Project has.
 */
const makeSetup = Effect.gen(function* () {
  const kept = yield* Layer.build(
    SkillMaterializer.layer.pipe(
      Layer.provideMerge(SkillSource.layerHome),
      Layer.provideMerge(SkillStore.layer),
      Layer.provide(SkillsDatabase.layerMemory),
      Layer.provideMerge(ProductStore.layer),
      Layer.provide(ProductsDatabase.layerMemory),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "moorage-skills-tools-" })),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  );
  const products = yield* ProductStore.ProductStore.pipe(Effect.provideContext(kept));
  const store = yield* SkillStore.SkillStore.pipe(Effect.provideContext(kept));
  const source = yield* SkillSource.SkillSource.pipe(Effect.provideContext(kept));
  const materializer = yield* SkillMaterializer.SkillMaterializer.pipe(Effect.provideContext(kept));
  const product = yield* products.addProduct({ name: "Wayfarer" });
  const project = yield* products.addProject({ product: product.slug, repository: REPOSITORY });
  const other = yield* products.addProduct({ name: "Other" });
  const otherProject = yield* products.addProject({
    product: other.slug,
    repository: "github.com/example/other-app",
  });

  const layerThreadSkills = Layer.succeed(
    ThreadSkills.ThreadSkills,
    ThreadSkills.ThreadSkills.of({
      resolve: () => Effect.succeed(null),
      outOfDate: () => Effect.succeed({ ended: false, changed: [] }),
      received: () => Effect.void,
      forThread: () =>
        source.forRepository(REPOSITORY).pipe(
          Effect.map((set) => ({
            kept: true,
            projects: set === null ? [] : [set.project],
            setDigest: set?.setDigest ?? null,
            skills: set?.skills ?? [],
            given: null,
            copy: null,
          })),
        ),
    }),
  );
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const toolsOver = Effect.fnUntraced(function* (
    services: Layer.Layer<never> | Layer.Layer<SkillStore.SkillStore | ProductStore.ProductStore>,
  ) {
    const context = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(SkillHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerThreadSkills,
            Layer.succeed(SkillSource.SkillSource, source),
            Layer.succeed(SkillMaterializer.SkillMaterializer, materializer),
            Layer.succeed(ThreadManagementService.ThreadManagementService, threads),
            NodeServices.layer,
            services,
          ),
        ),
      ),
    );
    const toolkit = yield* MoorageSkillsToolkit.pipe(Effect.provideContext(context));
    return <Name extends keyof typeof MoorageSkillsToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
      { capabilities = ["skills", "skills-propose"], threadId = THREAD }: CallOptions = {},
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) =>
            chunk.at(-1)!.result as Tool.Success<(typeof MoorageSkillsToolkit.tools)[Name]>,
        ),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          invocation(capabilities, threadId),
        ),
        Effect.provideContext(context),
      );
  });

  const add = (name: string, scope: MoorageSkillScope) =>
    store.create(
      {
        name,
        scope,
        files: [
          { path: "SKILL.md", text: skillMd(name), executable: false },
          { path: "scripts/run.sh", text: "#!/bin/sh\necho one\n", executable: true },
        ],
      },
      PERSON,
    );
  return {
    store,
    add,
    product: { kind: "product", slug: product.slug } as const,
    project: { kind: "project", slug: project.slug } as const,
    otherProject: { kind: "project", slug: otherProject.slug } as const,
    call: yield* toolsOver(
      Layer.merge(
        Layer.succeed(SkillStore.SkillStore, store),
        Layer.succeed(ProductStore.ProductStore, products),
      ),
    ),
    callOnCopy: yield* toolsOver(Layer.empty),
  };
});

it.layer(layerThreads)("Skills tools", (it) => {
  it.effect("list what the thread has, and with all what its Project could use", () =>
    Effect.gen(function* () {
      const { add, call, callOnCopy, otherProject, product, project, store } = yield* makeSetup;
      yield* add("everywhere", { kind: "shared" });
      yield* add("ours", product);
      yield* add("hidden", otherProject);
      yield* add("switched-off", project);
      const { bindings } = (yield* store.get("switched-off")).skill;
      yield* store.setBinding(
        {
          name: "switched-off",
          target: project,
          mode: "off",
          pinnedRev: null,
          expectedRevision: bindings[0]!.revision,
        },
        PERSON,
      );
      const names = (result: { readonly skills: ReadonlyArray<{ readonly name: string }> }) =>
        result.skills.map((skill) => skill.name);

      // Off here, and its newest version is only tried in another Project.
      const { bindings: everywhere } = yield* store.setBinding(
        {
          name: "everywhere",
          target: project,
          mode: "off",
          pinnedRev: null,
          expectedRevision: null,
        },
        PERSON,
      );
      yield* store.publish(
        {
          name: "everywhere",
          expectedHeadRev: 1,
          onlyFor: otherProject.slug,
          changes: [{ path: "scripts/run.sh", replace: { old: "one", new: "two" } }],
        },
        PERSON,
      );
      const read = yield* call("skill_read", { name: "everywhere", path: "SKILL.md" });
      assert.strictEqual(read.rev, 1);
      yield* store.resetBinding(
        {
          name: "everywhere",
          target: project,
          expectedRevision: everywhere.find(({ target }) => target.kind === "project")!.revision,
        },
        PERSON,
      );

      const active = yield* call("skill_list", {});
      assert.deepStrictEqual(active.projects, [project.slug]);
      assert.sameMembers(names(active), ["everywhere", "ours"]);
      assert.deepStrictEqual(names(yield* call("skill_list", { query: "OURS" })), ["ours"]);
      const all = yield* call("skill_list", { all: true });
      assert.sameMembers(names(all), ["everywhere", "ours", "switched-off"]);
      assert.sameMembers(names(yield* callOnCopy("skill_list", { all: true })), [
        "everywhere",
        "ours",
      ]);
    }),
  );

  it.effect("read the version the thread has, also on a computer with only a copy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { add, call, callOnCopy, otherProject, project, store } = yield* makeSetup;
      yield* add("deploy", project);
      yield* add("hidden", otherProject);
      const { bindings } = (yield* store.get("deploy")).skill;
      yield* store.setBinding(
        {
          name: "deploy",
          target: project,
          mode: "listed",
          pinnedRev: 1,
          expectedRevision: bindings[0]!.revision,
        },
        PERSON,
      );
      yield* store.publish(
        {
          name: "deploy",
          expectedHeadRev: 1,
          changes: [{ path: "scripts/run.sh", replace: { old: "one", new: "two" } }],
        },
        PERSON,
      );

      for (const read of [call, callOnCopy]) {
        const skill = yield* read("skill_read", { name: "moorage:deploy" });
        assert.deepInclude(skill, { name: "deploy", rev: 1 });
        assert.isTrue("folder" in skill && skill.folder !== null);
        if (!("folder" in skill) || skill.folder === null) return;
        const onDisk = yield* fileSystem.readFileString(`${skill.folder}/scripts/run.sh`);
        assert.strictEqual(onDisk, "#!/bin/sh\necho one\n");
        // Read-only folders would stop the test's temporary folder from being removed.
        yield* fileSystem.chmod(skill.folder, 0o755);
        yield* fileSystem.chmod(`${skill.folder}/scripts`, 0o755);
        const script = yield* read("skill_read", { name: "deploy", path: "scripts/run.sh" });
        assert.deepInclude(script, { executable: true, text: "#!/bin/sh\necho one\n" });
        const unseen = yield* read("skill_read", { name: "hidden" }).pipe(Effect.flip);
        assert.strictEqual(unseen._tag, "MoorageSkillNotFoundError");
      }
      // Version 1 is what this thread has: a change made from it must not undo version 2.
      const skill = yield* call("skill_read", { name: "deploy" });
      assert.include("newer" in skill ? skill.newer : "", "rev: 2");
      const older = yield* call("skill_propose", {
        name: "deploy",
        baseRevision: skill.rev,
        changes: [{ path: "scripts/run.sh", text: "#!/bin/sh\necho one\necho more\n" }],
      }).pipe(Effect.flip);
      assert.deepInclude(older, { code: "invalid_request" });
      assert.include(older.message, "rev: 2");
      assert.deepStrictEqual((yield* store.listProposals()).proposals, []);

      const newest = yield* call("skill_read", { name: "deploy", rev: 2, path: "scripts/run.sh" });
      assert.deepInclude(newest, { rev: 2, text: "#!/bin/sh\necho two\n" });
      const outside = yield* call("skill_read", { name: "deploy", path: "../secret" }).pipe(
        Effect.flip,
      );
      assert.deepInclude(outside, { reason: "invalid-path" });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("suggest a new skill for the thread's own Project unless another scope is named", () =>
    Effect.gen(function* () {
      const { call, otherProject, project, store } = yield* makeSetup;
      // Written from a skill on disk, with something new under Moorage's note.
      const onDisk = `${withSkillNote(skillMd("smoke"), true)}\n## New\n`;
      const changes = [{ path: "SKILL.md", text: onDisk }];

      const suggested = yield* call("skill_propose", { name: "moorage:smoke", changes });
      assert.deepInclude(suggested, { status: "pending", skillName: "smoke", scope: project });
      const [proposal] = (yield* store.listProposals()).proposals;
      const { files } = yield* store.getProposal(proposal!.id);
      assert.strictEqual(files[0]?.text, `${skillMd("smoke")}\n## New\n`);
      assert.deepStrictEqual(proposal?.actor, {
        type: "agent",
        name: "codex in “Fix skills”",
        client: "codex",
        thread: { environmentId: HOME, threadId: THREAD },
      });
      assert.deepStrictEqual((yield* store.list()).skills, []);

      const shared = yield* call("skill_propose", {
        name: "smoke",
        scope: { kind: "shared" },
        changes,
      });
      assert.deepStrictEqual(shared.scope, { kind: "shared" });
      const elsewhere = yield* call("skill_propose", {
        name: "smoke",
        scope: otherProject,
        changes,
      }).pipe(Effect.flip);
      assert.strictEqual(elsewhere._tag, "MoorageSkillScopeViolationError");
    }),
  );

  it.effect("suggest changes only to skills the thread may read, and never move one", () =>
    Effect.gen(function* () {
      const { add, call, otherProject, project, store } = yield* makeSetup;
      yield* add("deploy", project);
      yield* add("hidden", otherProject);
      const changes = [{ path: "scripts/run.sh", replace: { old: "one", new: "two" } }];

      const unseen = yield* call("skill_propose", {
        name: "hidden",
        baseRevision: 1,
        changes: [{ path: "SKILL.md", replace: { old: "a guess", new: "" } }],
      }).pipe(Effect.flip);
      assert.strictEqual(unseen._tag, "MoorageSkillNotFoundError");
      const moved = yield* call("skill_propose", {
        name: "deploy",
        baseRevision: 1,
        scope: { kind: "shared" },
        changes,
      }).pipe(Effect.flip);
      assert.deepInclude(moved, { _tag: "OrchestratorMcpFailure", code: "invalid_request" });
      assert.deepStrictEqual((yield* store.listProposals()).proposals, []);

      yield* call("skill_propose", { name: "deploy", baseRevision: 1, changes });
      const { proposals, skill } = yield* store.get("deploy");
      assert.strictEqual(proposals.length, 1);
      assert.strictEqual(skill.headRev, 1);
    }),
  );

  it.effect("take back a thread's own suggestion and nobody else's", () =>
    Effect.gen(function* () {
      const { call, store } = yield* makeSetup;
      const changes = [{ path: "SKILL.md", text: skillMd("smoke") }];
      yield* call("skill_propose", { name: "smoke", changes });

      const foreign = yield* call(
        "skill_propose",
        { name: "smoke", withdraw: true },
        { threadId: OTHER_THREAD },
      ).pipe(Effect.flip);
      assert.deepInclude(foreign, { code: "invalid_request" });
      const pending = store.listProposals({ status: "pending" });
      assert.strictEqual((yield* pending).proposals.length, 1);

      const taken = yield* call("skill_propose", { name: "smoke", withdraw: true });
      assert.strictEqual(taken.status, "withdrawn");
      assert.strictEqual((yield* pending).proposals.length, 0);
    }),
  );

  it.effect("publish only what a person agreed to in this thread, after it was suggested", () =>
    Effect.gen(function* () {
      const { add, call, project, store } = yield* makeSetup;
      yield* add("deploy", project);
      yield* TestClock.setTime(1_000);
      const suggest = (body: string) =>
        call("skill_propose", {
          name: "deploy",
          baseRevision: 1,
          changes: [{ path: "SKILL.md", text: skillMd("deploy", body) }],
        });
      const { proposalId } = yield* suggest("Ask first.");
      const decide = (words: string, options?: CallOptions) =>
        call("skill_decide", { proposalId, decision: "publish", words }, options);

      const refused: ReadonlyArray<
        readonly [string, ReadonlyArray<OrchestrationV2ConversationMessage>]
      > = [
        ["yes, publish it", []],
        ["yes, publish it", [message("yes, publish it", 900)]],
        ["yes, publish it", [message("yes, publish it", 1_100, { role: "assistant" })]],
        ["yes, publish it", [message("yes, publish it", 1_100, { createdBy: "agent" })]],
        ["yes, publish it", [message("yes, publish it", 1_100, { creationSource: "mcp" })]],
        ["yes, publish it", [message("yes, publish it", 1_100, { senderThreadId: OTHER_THREAD })]],
        [
          "yes, publish it",
          [message("yes, publish it", 1_100, { scheduledTaskId: ScheduledTaskId.make("daily") })],
        ],
        ["yes", [message("Yesterday it still worked", 1_100)]],
        ["…", [message("Hm…", 1_100)]],
      ];
      for (const [words, messages] of refused) {
        thread.messages = messages;
        assert.deepInclude(yield* decide(words).pipe(Effect.flip), { code: "invalid_request" });
      }
      thread.messages = [
        message("Looks good.\nYes,  publish it!", 1_100),
        message("And hurry", 1_200),
      ];
      assert.deepInclude(
        yield* decide("yes, publish it", { threadId: OTHER_THREAD }).pipe(Effect.flip),
        { code: "invalid_request" },
      );
      assert.strictEqual((yield* store.get("deploy")).skill.headRev, 1);

      assert.deepInclude(yield* decide("yes, publish it"), { status: "published", rev: 2 });
      const [newest] = (yield* store.get("deploy")).revisions;
      assert.strictEqual(newest!.reviewNote, "Looks good.\nYes,  publish it!");
      assert.deepStrictEqual(newest!.reviewedBy, {
        type: "person",
        name: null,
        thread: { environmentId: HOME, threadId: THREAD },
      });
      assert.deepInclude(yield* decide("yes, publish it").pipe(Effect.flip), {
        code: "invalid_request",
      });
    }),
  );

  it.effect("leave to a click what can run commands, and what changed since", () =>
    Effect.gen(function* () {
      const { add, call, project, store } = yield* makeSetup;
      yield* add("deploy", project);
      thread.messages = [message("yes", 5_000)];
      yield* TestClock.setTime(1_000);
      const decide = (proposalId: string, decision: "publish" | "reject") =>
        call("skill_decide", { proposalId, decision, words: "yes" });
      for (const change of [
        { path: "scripts/run.sh", replace: { old: "one", new: "two" } },
        { path: "SKILL.md", text: skillMd("deploy", "First `npm install -g acme`.") },
      ]) {
        const risky = yield* call("skill_propose", {
          name: "deploy",
          baseRevision: 1,
          changes: [change],
        });
        assert.include(risky.message, "only the person can publish it");
        assert.deepInclude(yield* decide(risky.proposalId, "publish").pipe(Effect.flip), {
          code: "invalid_request",
        });
        assert.deepInclude(yield* decide(risky.proposalId, "reject"), { status: "rejected" });
      }

      const text = yield* call("skill_propose", {
        name: "deploy",
        baseRevision: 1,
        changes: [{ path: "SKILL.md", text: skillMd("deploy", "Ask first.") }],
      });
      yield* store.publish(
        {
          name: "deploy",
          expectedHeadRev: 1,
          changes: [{ path: "SKILL.md", text: skillMd("deploy", "Never ask.") }],
        },
        PERSON,
      );
      const late = yield* decide(text.proposalId, "publish").pipe(Effect.flip);
      assert.include(late.message, "rev: 2");
      assert.strictEqual((yield* store.get("deploy")).skill.headRev, 2);
    }),
  );

  it.effect("take a file from the thread's own folder, and from nowhere else", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { call, store } = yield* makeSetup;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      thread.folder = `${root}/work`;
      const picture = new Uint8Array([137, 80, 78, 71, 0, 255]);
      yield* fileSystem.makeDirectory(`${root}/work/art`, { recursive: true });
      yield* fileSystem.writeFile(`${root}/work/art/logo.png`, picture);
      yield* fileSystem.writeFileString(`${root}/secret.txt`, "secret");
      yield* fileSystem.symlink(`${root}/secret.txt`, `${root}/work/link.txt`);
      const suggest = (copyOf: string) =>
        call("skill_propose", {
          name: "brand",
          changes: [
            { path: "SKILL.md", text: skillMd("brand") },
            { path: "assets/logo.png", copyOf },
          ],
        });
      for (const outside of ["../secret.txt", `${root}/secret.txt`, "link.txt", "art", "none.png"])
        assert.deepInclude(yield* suggest(outside).pipe(Effect.flip), { code: "invalid_request" });

      const { proposalId } = yield* suggest("art/logo.png");
      const { files } = yield* store.getProposal(proposalId);
      const logo = files.find(({ path }) => path === "assets/logo.png")!;
      assert.deepStrictEqual(yield* store.fileContent(logo.binary!.digest), picture);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuse suggestions where the thread may only read", () =>
    Effect.gen(function* () {
      const { call, callOnCopy } = yield* makeSetup;
      const input = { name: "smoke", changes: [{ path: "SKILL.md", text: skillMd("smoke") }] };
      const refused = yield* call("skill_propose", input, { capabilities: ["skills"] }).pipe(
        Effect.flip,
      );
      assert.strictEqual(refused._tag, "McpCapabilityUnavailableError");
      const onCopy = yield* callOnCopy("skill_propose", input).pipe(Effect.flip);
      assert.deepInclude(onCopy, { _tag: "MoorageSkillUnavailableError", operation: "elsewhere" });
    }),
  );
});
