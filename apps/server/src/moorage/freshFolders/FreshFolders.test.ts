import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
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
  Layer.provide(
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

it.layer(layer)("FreshFolders", (it) => {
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
          branch: "t3/fix-the-crash",
          unpushedCommits: 0,
        });

        yield* git(folder, "config", "user.email", "test@test.com");
        yield* git(folder, "config", "user.name", "Test");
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
});
