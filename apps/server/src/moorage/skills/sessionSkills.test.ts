import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { MessageId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageResolvedSkill,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type {
  McpProviderSessionConfig,
  McpProviderSessionMoorageSkills,
} from "@t3tools/provider-core/server/mcpSession";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { agentTools } from "../../mcp/resolveAgentTools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SessionSkills from "./sessionSkills.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

const threadId = ThreadId.make("thread:one");
const skill = (name: string, effectiveRev: number): MoorageResolvedSkill => ({
  name,
  description: `About ${name}.`,
  scope: { kind: "shared" },
  mode: "listed",
  effectiveRev,
  headRev: effectiveRev,
  stalePin: false,
  digest: "0".repeat(64),
  hasScripts: false,
  sourceTarget: { kind: "everywhere" },
});

/** The real store, but for the one thread. */
const layerThread = Layer.effect(
  ProjectionStore.ProjectionStoreV2,
  Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
    ProjectionStore.ProjectionStoreV2.of({
      ...real,
      getThread: () =>
        Effect.succeed({
          worktreePath: "/worktree",
          lineage: { relationshipToParent: null },
        } as unknown as OrchestrationV2AppThread),
    }),
  ),
).pipe(
  Layer.provide(ProjectionStore.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layer),
);

/** Skills that are null are storage that does not answer. */
const setup = Effect.fnUntraced(function* (
  driver: string,
  first: ReadonlyArray<MoorageResolvedSkill> | null = [skill("alpha", 1)],
) {
  const now = { skills: first };
  const given: Array<ReadonlyArray<{ readonly name: string; readonly rev: number }>> = [];
  const live: { work: { skills: McpProviderSessionMoorageSkills | undefined } | null } = {
    work: null,
  };
  const services = Layer.mergeAll(
    McpProviderSessions.layer,
    layerThread,
    Layer.succeed(
      ThreadSkills.ThreadSkills,
      ThreadSkills.ThreadSkills.of({
        resolve: () =>
          now.skills === null
            ? Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))
            : Effect.succeed({
                projects: ["app"],
                set: { setDigest: "0".repeat(64), skills: now.skills },
              }),
        forThread: () =>
          now.skills === null
            ? Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))
            : Effect.succeed({
                kept: true,
                projects: ["app"],
                setDigest: "0".repeat(64),
                skills: now.skills,
                given: null,
                copy: null,
              }),
        outOfDate: ({ skills }) =>
          Effect.succeed({
            ended: false,
            changed: skills.flatMap(({ name, rev }) =>
              given.flat().some((other) => other.name === name && other.rev !== rev) ? [name] : [],
            ),
          }),
        received: (_, skills) =>
          Effect.sync(() => {
            given.push(skills);
          }),
      }),
    ),
    Layer.succeed(
      SkillMaterializer.SkillMaterializer,
      SkillMaterializer.SkillMaterializer.of({
        prepare: ({ skills }) =>
          Effect.succeed({
            inPlugin: skills.map(({ name }) => name),
            pluginDir: `/plugins/${skills.map((entry) => `${entry.name}${entry.effectiveRev}`).join("-")}`,
          }),
        bundleFolder: () => Effect.die("unused"),
      }),
    ),
  );
  const context = yield* Layer.build(services);
  const sessions = yield* Effect.provideContext(McpProviderSessions.McpProviderSessions, context);
  yield* sessions.set({ threadId, providerSessionId: "mcp" } as McpProviderSessionConfig);
  const skills = yield* SessionSkills.make({ withSessionLock: (_, effect) => effect }).pipe(
    Effect.provideContext(context),
  );
  const runtime = {
    driver: ProviderDriverKind.make(driver),
    providerSessionId: ProviderSessionId.make("session"),
    ...(driver === "pi" ? { launchedMoorageSkills: { pluginDir: "/plugins/alpha1" } } : {}),
    keptMoorageSkills: Effect.sync(() => live.work),
  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
  const runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/worktree",
  };
  yield* Effect.flatten(skills.opening({ threadId, driver: runtime.driver, runtimePolicy }));
  const turn = Effect.fnUntraced(function* (text: string) {
    const message = {
      messageId: MessageId.make("message"),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    } as const;
    const started = yield* skills.forTurn(runtime, { threadId, runtimePolicy, message });
    return {
      text: started.message.text,
      told: (started.runtimePolicy.productInstructions ?? []).map((entry) => entry.text).join(),
      plugin: (yield* sessions.read(threadId))?.moorageSkills?.pluginDir,
      given: given.map((set) => set.map(({ name, rev }) => `${name} ${rev}`).join()),
    };
  });
  const outdated = skills.outdated(runtime, { threadId, runtimePolicy });
  const inUse = Effect.map(sessions.read(threadId), (session) => session?.moorageSkills);
  /** The names hidden from the agent, as its session then keeps them. */
  const hidden = Effect.gen(function* () {
    const tools = yield* skills.hidingOwn(threadId, agentTools([], ["off-by-hand"]));
    yield* sessions.set({ ...(yield* sessions.read(threadId))!, tools });
    return tools.disabledSkills;
  });
  return { now, live, turn, outdated, inUse, hidden };
});

describe("sessionSkills", () => {
  it.effect("keeps the skills of a thread while they can't be read", () =>
    Effect.gen(function* () {
      const { now, turn } = yield* setup("codex");
      const before = yield* turn("Go");
      assert.include(before.told, "`alpha` (v1): About alpha.");
      now.skills = null;
      assert.deepEqual(yield* turn("Go"), before);

      // As after a restart: a thread without skills now, and no word that it lost any.
      const restarted = yield* setup("claudeAgent", null);
      assert.deepInclude(yield* restarted.turn("Go"), { told: "", given: [] });
      restarted.now.skills = [skill("alpha", 1)];
      assert.deepInclude(yield* restarted.turn("Go"), { told: "", given: ["alpha 1"] });
    }).pipe(Effect.scoped),
  );

  it.effect("tells every agent that only the text of a skill changed", () =>
    Effect.gen(function* () {
      for (const [driver, told] of [
        ["claudeAgent", "`moorage:alpha` (now version 2)"],
        ["codex", "`alpha` (v2): About alpha."],
        ["pi", "`alpha` (v2): About alpha."],
      ] as const) {
        const { now, turn } = yield* setup(driver);
        const before = yield* turn("Go");
        now.skills = [skill("alpha", 2)];
        const after = yield* turn("Go");
        assert.notInclude(before.told, "2");
        assert.include(after.told, told);
        // The same text again: a provider sends it once.
        assert.strictEqual((yield* turn("Go")).told, after.told);
        now.skills = [skill("alpha", 1)];
        assert.notStrictEqual((yield* turn("Go")).told, after.told);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("tells a Claude process that holds work what changed, and leaves it running", () =>
    Effect.gen(function* () {
      const { now, live, turn, inUse } = yield* setup("claudeAgent");
      yield* turn("Go");
      live.work = { skills: yield* inUse };
      now.skills = [skill("alpha", 2), skill("beta", 1)];
      const held = yield* turn("Use $moorage:beta");
      assert.strictEqual(held.plugin, "/plugins/alpha1");
      assert.include(held.told, "old version: `moorage:alpha` (now version 2)");
      assert.include(held.told, "`skill_read`: `moorage:beta` (About beta.)");
      assert.include(held.text, "`skill_read`");
      assert.strictEqual(held.given.at(-1), "alpha 2,beta 1");
      now.skills = [];
      const none = yield* turn("Go on");
      assert.strictEqual(none.plugin, "/plugins/alpha1");
      assert.include(none.told, "no managed skills any more");
      now.skills = [skill("alpha", 2), skill("beta", 1)];
      live.work = null;
      const next = yield* turn("Use $moorage:beta");
      assert.deepInclude(next, { text: "Use $moorage:beta", plugin: "/plugins/alpha2-beta1" });
      assert.strictEqual(next.given.at(-1), "alpha 2,beta 1");
    }).pipe(Effect.scoped),
  );

  it.effect("hides an agent's own skill only where the thread gets the one in its place", () =>
    Effect.gen(function* () {
      const { now, hidden } = yield* setup("codex", [
        { ...skill("alpha", 1), replacesOwn: true },
        skill("beta", 1),
      ]);
      assert.deepEqual(yield* hidden, ["alpha", "off-by-hand"]);
      now.skills = null;
      assert.deepEqual(yield* hidden, ["alpha", "off-by-hand"]);
      now.skills = [skill("beta", 1)];
      assert.deepEqual(yield* hidden, ["off-by-hand"]);
    }).pipe(Effect.scoped),
  );

  it.effect("wants a new Pi for a changed set only", () =>
    Effect.gen(function* () {
      const { now, turn, outdated } = yield* setup("pi");
      assert.isFalse(yield* outdated);
      now.skills = null;
      assert.isFalse(yield* outdated);
      now.skills = [skill("alpha", 1), skill("beta", 1)];
      assert.isTrue(yield* outdated);
      // Pi has it under the bare name, where a skill of the repository can be too.
      assert.include((yield* turn("$moorage:alpha")).text, "`skill_read`");
    }).pipe(Effect.scoped),
  );
});
