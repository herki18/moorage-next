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

/** `now.skills` null is storage that does not answer. */
const setup = Effect.fnUntraced(function* (driver: string) {
  const now: { skills: ReadonlyArray<MoorageResolvedSkill> | null } = {
    skills: [skill("alpha", 1)],
  };
  const given: Array<string> = [];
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
        forThread: () => Effect.die("unused"),
        hasEnded: () => Effect.succeed(false),
        received: (_, skills) =>
          Effect.sync(() => {
            given.push(skills.map(({ name, rev }) => `${name} ${rev}`).join());
          }),
      }),
    ),
    Layer.succeed(
      SkillMaterializer.SkillMaterializer,
      SkillMaterializer.SkillMaterializer.of({
        prepare: ({ skills }) =>
          Effect.succeed({
            native: skills.map(({ name }) => name),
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
  const providerSessionId = ProviderSessionId.make("session");
  const runtime = {
    driver: ProviderDriverKind.make(driver),
    providerSessionId,
    keptMoorageSkills: Effect.sync(() => live.work),
  } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
  const runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/worktree",
  };
  yield* Effect.flatten(
    skills.opening({ threadId, providerSessionId, driver: runtime.driver, runtimePolicy }),
  );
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
      given: given.at(-1),
    };
  });
  const outdated = skills.outdated(runtime, { threadId, runtimePolicy });
  const inUse = Effect.map(sessions.read(threadId), (session) => session?.moorageSkills);
  return { now, live, turn, outdated, inUse };
});

describe("sessionSkills", () => {
  it.effect("keeps the skills of a thread while they can't be read", () =>
    Effect.gen(function* () {
      const { now, turn } = yield* setup("codex");
      const before = yield* turn("Use $moorage:alpha");
      assert.strictEqual(before.text, "Use $alpha");
      assert.include(before.told, "`alpha`: About alpha.");
      now.skills = null;
      assert.deepEqual(yield* turn("Use $moorage:alpha"), before);
      now.skills = [];
      assert.deepEqual(yield* turn("Go on"), {
        text: "Go on",
        told: "",
        plugin: undefined,
        given: "",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a Claude process that holds work on the skills it started with", () =>
    Effect.gen(function* () {
      const { now, live, turn, inUse } = yield* setup("claudeAgent");
      assert.strictEqual((yield* turn("Go")).told, "");
      live.work = { skills: yield* inUse };
      now.skills = [skill("alpha", 2), skill("beta", 1)];
      const held = yield* turn("Use $moorage:beta");
      assert.deepInclude(held, { plugin: "/plugins/alpha1", given: "alpha 1" });
      assert.include(held.text, "`skill_read`");
      live.work = null;
      const next = yield* turn("Use $moorage:beta");
      assert.deepInclude(next, { plugin: "/plugins/alpha2-beta1", given: "alpha 2,beta 1" });
      assert.strictEqual(next.text, "Use $moorage:beta");
    }).pipe(Effect.scoped),
  );

  it.effect("wants a new Pi for a changed set, and has a busy one read what it lacks", () =>
    Effect.gen(function* () {
      const { now, turn, outdated } = yield* setup("pi");
      assert.isFalse(yield* outdated);
      now.skills = [skill("alpha", 1), skill("beta", 1)];
      assert.isTrue(yield* outdated);
      const { text } = yield* turn("$moorage:alpha and $moorage:beta");
      assert.isTrue(text.startsWith("$alpha and $moorage:beta\n\n"));
      assert.include(text, "`skill_read`");
    }).pipe(Effect.scoped),
  );
});
