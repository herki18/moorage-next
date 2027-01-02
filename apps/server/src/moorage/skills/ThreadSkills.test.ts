import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  type MoorageResolvedSkill,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as SkillSource from "./SkillSource.ts";
import * as ThreadSkills from "./ThreadSkills.ts";

const remote = (canonicalKey: string): RepositoryIdentity => ({
  canonicalKey,
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}.git` },
});
const FOLDERS: Record<string, RepositoryIdentity | null> = {
  "/app": remote("github.com/example/app"),
  "/app-worktree": remote("github.com/Example/App"),
  "/api": remote("github.com/example/api"),
  // Git names the original as this checkout's repository, and `origin` as the fork.
  "/fork": { ...remote("github.com/upstream/app"), origin: remote("github.com/example/app") },
  "/other": remote("github.com/example/other"),
  "/scratch": null,
};
const skill = (name: string, effectiveRev: number): MoorageResolvedSkill => ({
  name,
  description: name,
  scope: { kind: "shared" },
  mode: "listed",
  effectiveRev,
  headRev: 3,
  stalePin: false,
  digest: String(effectiveRev).repeat(64),
  hasScripts: false,
  sourceTarget: { kind: "everywhere" },
});
const SETS: Record<string, ReadonlyArray<MoorageResolvedSkill>> = {
  app: [skill("lint", 2), skill("ship", 1)],
  api: [skill("lint", 3), skill("schema", 1)],
};

const layerSource = Layer.succeed(
  SkillSource.SkillSource,
  SkillSource.SkillSource.of({
    forRepository: (key) => {
      const project = key.replace("github.com/example/", "");
      if (project === "broken")
        return Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }));
      const skills = SETS[project];
      return Effect.succeed(
        skills === undefined
          ? null
          : { project, product: "wayfarer", setDigest: "0".repeat(64), skills, brokenPins: [] },
      );
    },
    files: () => Effect.succeed([]),
    fileContent: () => Effect.fail(new MoorageSkillUnavailableError({ operation: "query" })),
    origin: Effect.succeed({ kept: true, copy: null }),
    changes: Stream.empty,
  }),
);

const projectId = ProjectId.make("project:skills");
const threadId = ThreadId.make("thread:one");
const thread = (id: string, parent: string | null) => ({
  id: ThreadId.make(id),
  lineage: {
    parentThreadId: parent === null ? null : ThreadId.make(parent),
    relationshipToParent: parent === null ? null : ("fork" as const),
    rootThreadId: threadId,
  },
});
/** The real store, but for one fork of the thread. */
const layerThread = Layer.effect(
  ProjectionStore.ProjectionStoreV2,
  Effect.map(ProjectionStore.ProjectionStoreV2, (real) =>
    ProjectionStore.ProjectionStoreV2.of({
      ...real,
      findThread: (id) =>
        id === "thread:fork"
          ? Effect.succeed(thread(id, threadId) as OrchestrationV2AppThread)
          : real.findThread(id),
    }),
  ),
).pipe(Layer.provide(ProjectionStore.layer));
const layerStores = Layer.merge(ProjectStore.layer, layerThread).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerThreads = ThreadSkills.layer.pipe(
  Layer.provide(MoorageDatabase.layerMemory),
  Layer.provide(
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: (cwd) =>
        Effect.succeed(FOLDERS[cwd] ?? FOLDERS[cwd.slice(cwd.lastIndexOf("/"))] ?? null),
    }),
  ),
  Layer.provide(
    WorkspaceFolders.layer.pipe(
      Layer.provide(Layer.merge(TaskFolderStore.layer, GitVcsDriver.layer)),
    ),
  ),
  Layer.provideMerge(layerStores),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-thread-skills-" }).pipe(
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
const layer = layerThreads.pipe(Layer.provide(layerSource));

describe("ThreadSkills", () => {
  it.effect("gives a checkout its own Project's skills, and the first folder's of two", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadSkills.ThreadSkills;
      const found = (...folders: ReadonlyArray<string>) =>
        Effect.map(
          threads.resolve(folders),
          (result) =>
            result && [
              result.projects,
              result.set.skills.map(({ name, effectiveRev }) => `${name} ${effectiveRev}`),
            ],
        );
      const app = [["app"], ["lint 2", "ship 1"]];
      assert.deepEqual(yield* found("/app"), app);
      assert.deepEqual(yield* found("/app-worktree"), app);
      assert.deepEqual(yield* found("/fork"), app);
      assert.isNull(yield* found("/other"));
      assert.isNull(yield* found("/scratch"));
      assert.deepEqual(yield* found("/scratch", "/api", "/app"), [
        ["api", "app"],
        ["lint 3", "schema 1", "ship 1"],
      ]);

      // A draft gets those of the folders its project tracks, as its first turn does.
      const fileSystem = yield* FileSystem.FileSystem;
      const top = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${top}/app`);
      yield* fileSystem.makeDirectory(`${top}/api`);
      const at = "2026-01-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        aggregateKind: "project",
        aggregateId: projectId,
        sequence: 1,
        occurredAt: at,
        eventId: EventId.make("event:project"),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "App",
          workspaceRoot: `${top}/app`,
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [{ name: "api", path: `${top}/api` }],
          createdAt: at,
          updatedAt: at,
        },
      });
      const draft = yield* threads.forThread({ projectId });
      assert.deepInclude(draft, { kept: true, projects: ["app", "api"], given: null });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("knows what the last turn got, and what a conversation says that no longer holds", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadSkills.ThreadSkills;
      const one = thread(threadId, null);
      const check = (of: typeof one, ...skills: ReadonlyArray<readonly [string, number]>) =>
        threads.outOfDate({ thread: of, skills: skills.map(([name, rev]) => ({ name, rev })) });
      const fine = { ended: false, changed: [] };
      assert.deepEqual(yield* check(one, ["lint", 1]), fine);
      yield* threads.received(threadId, [{ name: "lint", rev: 1 }]);
      yield* threads.received(threadId, [
        { name: "ship", rev: 1 },
        { name: "lint", rev: 1 },
      ]);
      assert.deepEqual((yield* threads.forThread({ threadId })).given, [
        { name: "lint", rev: 1 },
        { name: "ship", rev: 1 },
      ]);
      assert.deepEqual(yield* check(one, ["lint", 1], ["ship", 1], ["new", 1]), fine);
      assert.deepEqual(yield* check(one, ["lint", 1]), { ended: true, changed: [] });
      yield* threads.received(threadId, [
        { name: "lint", rev: 2 },
        { name: "ship", rev: 1 },
      ]);
      const changed = { ended: false, changed: ["lint"] };
      assert.deepEqual(yield* check(one, ["lint", 2], ["ship", 1]), changed);
      // A pin back to the first version, which the thread read before the second.
      assert.deepEqual(yield* check(one, ["lint", 1], ["ship", 1]), changed);
      for (const fork of [thread("thread:fork", threadId), thread("thread:third", "thread:fork")]) {
        assert.deepEqual(yield* check(fork, ["lint", 2]), { ended: true, changed: ["lint"] });
      }
      yield* threads.received(threadId, []);
      // Back on, while the conversation still says that it ended.
      assert.isTrue((yield* check(one, ["lint", 2], ["ship", 1])).ended);
      assert.deepEqual((yield* threads.forThread({ threadId })).given, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("answers on a server that has no skills to give", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadSkills.ThreadSkills;
      assert.isNull(yield* threads.resolve(["/app"]));
      assert.strictEqual((yield* threads.forThread({})).kept, false);
    }).pipe(Effect.provide(layerThreads)),
  );
});
