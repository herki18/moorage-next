import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as FreshFolders from "./FreshFolders.ts";

const layer = FreshFolders.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(ServerSettings.layerTest(), ProjectStore.layer, ProjectionStore.layer).pipe(
      Layer.provide(SqlitePersistence.layerMemory),
    ),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fresh-folders-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.pipe(
    Effect.flatMap((driver) =>
      driver.execute({ operation: "FreshFolders.test", cwd, args, timeoutMs: 10_000 }),
    ),
    Effect.map((result) => result.stdout.trim()),
  );

/** A shared copy with one pushed commit on main, cloned from a bare remote. */
const sharedCopy = Effect.fn("FreshFoldersTest.sharedCopy")(function* (root: string, name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const remote = path.join(root, `${name}-remote.git`);
  const shared = path.join(root, name, name);
  yield* fileSystem.makeDirectory(path.dirname(shared), { recursive: true });
  yield* git(root, "init", "--bare", "--initial-branch=main", remote);
  yield* git(root, "clone", remote, shared);
  yield* git(shared, "config", "user.email", "test@test.com");
  yield* git(shared, "config", "user.name", "Test");
  yield* fileSystem.writeFileString(path.join(shared, "README.md"), "hello\n");
  yield* git(shared, "add", "README.md");
  yield* git(shared, "commit", "-m", "first");
  yield* git(shared, "push", "origin", "main");
  yield* git(shared, "fetch", "origin");
  return shared;
});

const addProject = Effect.fn("FreshFoldersTest.addProject")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    eventId: EventId.make(`event-${projectId}`),
    type: "project.created",
    occurredAt: "2026-12-17T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId,
      title: projectId,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    },
  });
});

it.layer(layer)("FreshFolders", (it) => {
  it.effect("two launches with the same first words get two folders", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const freshFolders = yield* FreshFolders.FreshFolders;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fresh-folders-" });
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        freshFoldersDirectory: path.join(root, "threads"),
      });
      const input = {
        projectId: ProjectId.make("project:plan"),
        projectRoot: path.join(root, "app"),
        message: "Fix the crash",
        branch: "t3/fix",
      };
      const [first, second] = yield* Effect.all(
        [freshFolders.plan(input), freshFolders.plan(input)],
        { concurrency: 2 },
      );
      const planned = [first?.path, second?.path].toSorted();
      assert.deepStrictEqual([first?.suffix, second?.suffix].toSorted(), [2, null]);
      assert.deepStrictEqual(planned, [
        path.join(root, "threads", "app", "fix-the-crash"),
        path.join(root, "threads", "app", "fix-the-crash-2"),
      ]);

      // A folder already in use is never cloned into, nor removed.
      yield* fileSystem.writeFileString(path.join(planned[0]!, "work.txt"), "mine\n");
      const refused = yield* freshFolders
        .makeCopy({
          sharedCopy: yield* sharedCopy(root, "app"),
          path: planned[0]!,
          branch: "t3/fix",
          startRef: "refs/remotes/origin/main",
          baseRefName: "refs/remotes/origin/main",
          progress: {},
        })
        .pipe(Effect.flip);
      assert.include(refused.detail, "already in use");
      assert.isTrue(yield* fileSystem.exists(path.join(planned[0]!, "work.txt")));

      yield* freshFolders.release(planned[1]!);
      assert.isFalse(yield* fileSystem.exists(planned[1]!));
    }).pipe(Effect.scoped),
  );

  it.effect("a copy warns of uncommitted files and of unpushed commits on any branch", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const freshFolders = yield* FreshFolders.FreshFolders;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fresh-folders-" });
      const shared = yield* sharedCopy(root, "app");
      const folder = path.join(root, "threads", "app", "main");
      // The new branch shares the clone's own branch name.
      yield* freshFolders.makeCopy({
        sharedCopy: shared,
        path: folder,
        branch: "main",
        startRef: "refs/remotes/origin/main",
        baseRefName: "refs/remotes/origin/main",
        progress: {},
      });
      assert.strictEqual(yield* git(folder, "branch", "--show-current"), "main");
      const clean = yield* freshFolders.inspect(folder);
      assert.strictEqual(clean.madeAs, "copy");
      assert.strictEqual(clean.unpushedCommits, 0);
      assert.isFalse(clean.localChanges);

      yield* fileSystem.writeFileString(path.join(folder, "notes.txt"), "draft\n");
      assert.isTrue((yield* freshFolders.inspect(folder)).localChanges);
      yield* fileSystem.remove(path.join(folder, "notes.txt"));

      yield* git(folder, "config", "user.email", "test@test.com");
      yield* git(folder, "config", "user.name", "Test");
      yield* git(folder, "switch", "-c", "side");
      yield* git(folder, "commit", "--allow-empty", "-m", "side work");
      yield* git(folder, "switch", "main");
      assert.strictEqual((yield* freshFolders.inspect(folder)).unpushedCommits, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("a project lists only its own folders when another's folder has its name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const freshFolders = yield* FreshFolders.FreshFolders;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fresh-folders-" });
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        freshFoldersDirectory: path.join(root, "threads"),
      });
      const ours = yield* sharedCopy(path.join(root, "a"), "app");
      const theirs = yield* sharedCopy(path.join(root, "b"), "app");
      const projectId = ProjectId.make("project:list-ours");
      yield* addProject(projectId, ours);
      for (const [shared, name] of [
        [ours, "ours"],
        [theirs, "theirs"],
      ] as const) {
        yield* freshFolders.makeCopy({
          sharedCopy: shared,
          path: path.join(root, "threads", "app", name),
          branch: `t3/${name}`,
          startRef: "refs/remotes/origin/main",
          baseRefName: "refs/remotes/origin/main",
          progress: {},
        });
      }
      yield* git(
        ours,
        "worktree",
        "add",
        "-b",
        "t3/tree",
        path.join(root, "threads", "app", "tree"),
      );
      yield* git(
        theirs,
        "worktree",
        "add",
        "-b",
        "t3/other",
        path.join(root, "threads", "app", "other"),
      );

      const listed = yield* freshFolders.list(projectId);
      assert.deepStrictEqual(
        listed.folders.map((folder) => [path.basename(folder.path), folder.madeAs]),
        [
          ["ours", "copy"],
          ["tree", "worktree"],
        ],
      );

      // Commits on a detached HEAD go with the worktree, as they would with a copy.
      const tree = path.join(root, "threads", "app", "tree");
      yield* git(tree, "checkout", "--detach");
      yield* git(tree, "commit", "--allow-empty", "-m", "detached work");
      const inspected = yield* freshFolders.inspect(tree);
      assert.strictEqual(inspected.madeAs, "worktree");
      assert.strictEqual(inspected.unpushedCommits, 1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a full copy is a clone of its own on a new branch, and keeps unpushed work unless forced",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const freshFolders = yield* FreshFolders.FreshFolders;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fresh-folders-" });
        const remote = path.join(root, "remote.git");
        const shared = path.join(root, "shared");
        yield* git(root, "init", "--bare", "--initial-branch=main", remote);
        yield* git(root, "clone", remote, shared);
        yield* git(shared, "config", "user.email", "test@test.com");
        yield* git(shared, "config", "user.name", "Test");
        yield* fileSystem.writeFileString(path.join(shared, "README.md"), "hello\n");
        yield* git(shared, "add", "README.md");
        yield* git(shared, "commit", "-m", "first");
        yield* git(shared, "push", "origin", "main");
        yield* git(shared, "fetch", "origin");

        const folder = path.join(root, "threads", "shared", "fix-the-crash");
        yield* freshFolders.makeCopy({
          sharedCopy: shared,
          path: folder,
          branch: "t3/fix-the-crash",
          startRef: "refs/remotes/origin/main",
          baseRefName: "refs/remotes/origin/main",
          progress: {},
        });

        assert.strictEqual(yield* git(folder, "remote", "get-url", "origin"), remote);
        assert.strictEqual(yield* git(folder, "branch", "--show-current"), "t3/fix-the-crash");
        assert.strictEqual(yield* git(folder, "branch", "--list"), "* t3/fix-the-crash");
        assert.strictEqual(
          yield* git(folder, "rev-parse", "HEAD"),
          yield* git(shared, "rev-parse", "origin/main"),
        );
        assert.deepStrictEqual(yield* freshFolders.inspect(folder), {
          freshFolder: true,
          madeAs: "copy",
          branch: "t3/fix-the-crash",
          unpushedCommits: 0,
          localChanges: false,
          threads: [],
        });

        yield* git(folder, "config", "user.email", "test@test.com");
        yield* git(folder, "config", "user.name", "Test");
        // Work on a detached HEAD is on no branch, and still only here.
        yield* git(folder, "checkout", "--detach");
        yield* git(folder, "commit", "--allow-empty", "-m", "work");
        assert.strictEqual((yield* freshFolders.inspect(folder)).unpushedCommits, 1);
        const refused = yield* driver
          .removeWorktree({ cwd: shared, path: folder })
          .pipe(Effect.flip);
        assert.include(refused.detail, "not pushed");
        assert.isTrue(yield* fileSystem.exists(folder));

        yield* driver.removeWorktree({ cwd: shared, path: folder, force: true });
        assert.isFalse(yield* fileSystem.exists(folder));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a fresh folder's branch takes its folder's suffix and keeps clear of the shared copy",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const freshFolders = yield* FreshFolders.FreshFolders;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fresh-folders-" });
        const shared = yield* sharedCopy(root, "app");
        yield* git(shared, "branch", "t3");
        yield* git(shared, "branch", "fix/kept");
        yield* git(shared, "remote", "add", "corp/origin", path.join(root, "app-remote.git"));
        yield* git(shared, "update-ref", "refs/remotes/corp/origin/shipped", "HEAD");
        const folder = path.join(root, "threads", "app", "fix-2");
        yield* freshFolders.makeCopy({
          sharedCopy: shared,
          path: folder,
          branch: "t3/tmp",
          startRef: "refs/remotes/origin/main",
          baseRefName: "refs/remotes/origin/main",
          progress: {},
        });
        const rename = (oldBranch: string, newBranch: string, suffix: number | null) =>
          freshFolders
            .renameBranch({ sharedCopy: shared, folder, suffix, oldBranch, newBranch })
            .pipe(Effect.map((renamed) => renamed.branch));

        assert.strictEqual(yield* rename("t3/tmp", "fix", 2), "fix-2");
        assert.strictEqual(yield* git(folder, "branch", "--show-current"), "fix-2");
        // The shared copy's `t3` holds every `t3/` name, so the name flattens.
        assert.strictEqual(yield* rename("fix-2", "t3/fix", null), "t3-fix");
        assert.strictEqual(yield* rename("t3-fix", "fix/kept", null), "fix/kept-1");
        assert.strictEqual(yield* rename("fix/kept-1", "main", null), "main-1");
        assert.strictEqual(yield* rename("main-1", "shipped", null), "shipped-1");

        // Git runs in no folder that is not a fresh folder.
        assert.deepStrictEqual(yield* freshFolders.inspect(shared), {
          freshFolder: false,
          madeAs: null,
          branch: null,
          unpushedCommits: null,
          localChanges: null,
          threads: [],
        });
      }).pipe(Effect.scoped),
  );
});
