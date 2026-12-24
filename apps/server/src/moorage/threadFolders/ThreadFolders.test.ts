import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as ThreadFolders from "./ThreadFolders.ts";

const layer = ThreadFolders.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(ServerSettings.layerTest(), ProjectStore.layer, ProjectionStore.layer).pipe(
      Layer.provide(SqlitePersistence.layerMemory),
    ),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-folders-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** The checks the clean-up and the Storage page use. They only need Git and the disk. */
const realChecks = Effect.map(StorageCleanup.StorageCleanup, ({ checks }) => checks).pipe(
  Effect.provide(
    StorageCleanup.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerActivation, Effect.never),
          Layer.succeed(ThreadManagement.ThreadManagementService, {} as never),
          Layer.succeed(GitWorkflowService.GitWorkflowService, {} as never),
          Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {} as never),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () => Stream.empty,
          } as never),
          Layer.succeed(SqlClient.SqlClient, {} as never),
          Layer.succeed(GitManager.GitManager, {} as never),
          Layer.succeed(TerminalManager.TerminalManager, {} as never),
          Layer.succeed(PendingSettleScripts.PendingSettleScripts, {} as never),
          Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, {} as never),
          Layer.succeed(TaskFolders.TaskFolders, {} as never),
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {} as never),
        ),
      ),
      Layer.provide(ProcessRunner.layer),
    ),
  ),
  Effect.orDie,
);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.pipe(
    Effect.flatMap((driver) =>
      driver.execute({ operation: "ThreadFolders.test", cwd, args, timeoutMs: 10_000 }),
    ),
    Effect.map((result) => result.stdout.trim()),
  );

/** A checkout with one pushed commit on main, cloned from a bare remote. */
const checkoutOf = Effect.fn("ThreadFoldersTest.checkoutOf")(function* (
  root: string,
  name: string,
) {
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

it.layer(layer)("ThreadFolders", (it) => {
  it.effect("a folder names all work that goes with it, wherever Git keeps it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const threadFolders = yield* ThreadFolders.ThreadFolders;
      const checks = yield* realChecks;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "thread-folders-" });
      const library = yield* checkoutOf(root, "library");
      const shared = yield* checkoutOf(root, "app");
      const write = (folder: string, name: string, text = "text\n") =>
        fileSystem
          .makeDirectory(path.dirname(path.join(folder, name)), { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFileString(path.join(folder, name), text)));
      yield* write(shared, ".gitignore", ".env\nnode_modules\n/notes\n/tools\n");
      yield* git(shared, "add", ".gitignore");
      const local = ["-c", "protocol.file.allow=always"];
      yield* git(
        shared,
        ...local,
        "submodule",
        "add",
        path.join(root, "library-remote.git"),
        "vendor/library",
      );
      yield* git(shared, "commit", "-m", "a submodule");
      yield* git(shared, "push", "origin", "main");
      yield* git(shared, "fetch", "origin");
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        worktreesDirectory: path.join(root, "worktrees"),
      });

      const commit = (folder: string, ...args: ReadonlyArray<string>) =>
        git(folder, "-c", "user.email=test@test.com", "-c", "user.name=Test", ...args);
      const withLibrary = (folder: string) =>
        git(folder, ...local, "submodule", "update", "--init").pipe(Effect.as(folder));
      const tree = Effect.fn("ThreadFoldersTest.tree")(function* (name: string) {
        const folder = path.join(root, "worktrees", "app", name);
        yield* git(shared, "worktree", "add", "-b", `tree/${name}`, folder);
        return yield* withLibrary(folder);
      });
      const loses = (folder: string) =>
        threadFolders.inspect(folder, checks).pipe(
          Effect.map((work) =>
            Object.fromEntries(
              Object.entries({
                changes: work?.localChanges,
                halfDone: work?.halfDone,
                commits: work?.looseCommits,
                submodule: work?.submoduleWork,
                worktrees: work?.worktrees,
                ignored: work?.ignoredFiles.length === 0 ? 0 : work?.ignoredFiles,
              }).filter(([, lost]) => lost !== false && lost !== 0),
            ),
          ),
        );

      // Git runs in no folder that is not kept for threads.
      assert.isNull(yield* threadFolders.inspect(shared, checks));

      const detached = yield* tree("detached");
      yield* git(detached, "checkout", "--detach");
      yield* commit(detached, "commit", "--allow-empty", "-m", "on no branch");
      yield* git(detached, "worktree", "add", "--detach", path.join(detached, "inner"));
      assert.deepStrictEqual(yield* loses(detached), { changes: true, commits: 1, worktrees: 1 });
      yield* git(detached, "tag", "kept");
      assert.deepStrictEqual(yield* loses(detached), { changes: true, worktrees: 1 });

      // A worktree's stashes and branches stay in the project's folder.
      const kept = yield* tree("kept");
      yield* write(kept, "README.md", "changed\n");
      yield* commit(kept, "stash", "push");
      yield* commit(kept, "commit", "--allow-empty", "-m", "on its branch");
      yield* write(kept, "node_modules/a.js");
      assert.deepStrictEqual(yield* loses(kept), {});

      const ignoring = yield* tree("ignoring");
      yield* write(ignoring, ".env");
      yield* write(ignoring, "notes/plan.md");
      yield* git(root, "clone", library, path.join(ignoring, "tools"));
      assert.deepStrictEqual(yield* loses(ignoring), { ignored: ["tools/", ".env", "notes/"] });

      const inside = yield* tree("inside");
      const submodule = path.join(inside, "vendor", "library");
      yield* write(submodule, ".git-ignored");
      const exclude = yield* git(submodule, "rev-parse", "--git-path", "info/exclude");
      yield* fileSystem.writeFileString(path.resolve(submodule, exclude), ".git-ignored\n");
      assert.deepStrictEqual(yield* loses(inside), { ignored: ["vendor/library/.git-ignored"] });
      yield* git(submodule, "switch", "-c", "side");
      yield* commit(submodule, "commit", "--allow-empty", "-m", "side work");
      yield* git(submodule, "checkout", "--detach", "origin/main");
      assert.deepStrictEqual(yield* loses(inside), {
        submodule: true,
        ignored: ["vendor/library/.git-ignored"],
      });

      // Added by accident, a repository counts as a submodule that nothing describes.
      const nested = yield* tree("nested");
      yield* git(root, "clone", library, path.join(nested, "nested"));
      yield* commit(path.join(nested, "nested"), "commit", "--allow-empty", "-m", "nested work");
      yield* git(nested, "add", "nested");
      yield* commit(nested, "commit", "-m", "with a repository");
      assert.deepStrictEqual(yield* loses(nested), { submodule: true });

      const hiding = yield* tree("hiding");
      yield* git(hiding, "update-index", "--skip-worktree", "README.md");
      yield* write(hiding, "README.md", "hidden\n");
      assert.deepStrictEqual(yield* loses(hiding), { changes: true });

      const rebasing = yield* tree("rebasing");
      yield* commit(rebasing, "commit", "--allow-empty", "-m", "to rebase");
      yield* write(rebasing, "README.md", "stashed by itself\n");
      yield* commit(
        rebasing,
        "-c",
        "sequence.editor=echo break >",
        "rebase",
        "--interactive",
        "--autostash",
        "HEAD~1",
      );
      assert.containsSubset(yield* loses(rebasing), { halfDone: true });
    }).pipe(Effect.scoped),
  );
});
