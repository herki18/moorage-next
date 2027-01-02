import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts/git";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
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
import { putMainFolderBack, readMainFolder } from "./mainFolder.ts";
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
          Layer.succeed(EventSink.EventSinkV2, {} as never),
          Layer.succeed(IdAllocator.IdAllocatorV2, {} as never),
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
                changes: work?.changedFiles.length === 0 ? 0 : work?.changedFiles,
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
      assert.deepStrictEqual(yield* loses(detached), {
        changes: ["inner/"],
        commits: 1,
        worktrees: 1,
      });
      yield* git(detached, "tag", "kept");
      assert.deepStrictEqual(yield* loses(detached), { changes: ["inner/"], worktrees: 1 });

      // A worktree's stashes and branches stay in the project's folder.
      const kept = yield* tree("kept");
      yield* write(kept, "README.md", "changed\n");
      yield* commit(kept, "stash", "push");
      yield* commit(kept, "commit", "--allow-empty", "-m", "on its branch");
      yield* write(kept, "node_modules/a.js");
      assert.deepStrictEqual(yield* loses(kept), {});
      assert.strictEqual((yield* threadFolders.inspect(kept, checks))?.branch, "tree/kept");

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
      assert.deepStrictEqual(yield* loses(hiding), { changes: ["README.md"] });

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

  it.effect("a Project's folder goes back to its branch, and never at the cost of work", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checks = yield* realChecks;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "main-folder-" });
      const shared = yield* checkoutOf(root, "app");
      const other = path.join(root, "other");
      yield* git(root, "clone", path.join(root, "app-remote.git"), other);
      const commit = (folder: string, ...args: ReadonlyArray<string>) =>
        git(folder, "-c", "user.email=test@test.com", "-c", "user.name=Test", "commit", ...args);
      const write = (name: string, text: string) =>
        fileSystem.writeFileString(path.join(shared, name), text);
      /** Somebody else's push, which this computer has not fetched. */
      const push = Effect.fnUntraced(function* (name: string, text: string) {
        yield* fileSystem.writeFileString(path.join(other, name), text);
        yield* git(other, "add", "--force", name);
        yield* commit(other, "-m", name);
        yield* git(other, "push", "origin", "main");
        return yield* git(other, "rev-parse", "HEAD");
      });
      const putBack = (idle: Effect.Effect<void, GitCommandError> = Effect.void) =>
        putMainFolderBack({ folder: shared, branch: "main", checks, idle });
      const refused = (idle?: Effect.Effect<void, GitCommandError>) =>
        putBack(idle).pipe(
          Effect.flip,
          Effect.map(({ reason, detail }) => [reason, detail]),
        );
      const head = git(shared, "rev-parse", "HEAD");

      assert.deepStrictEqual(yield* readMainFolder(shared, "main"), {
        branch: "main",
        behind: null,
      });
      assert.isNull(yield* readMainFolder(root, "main"));

      yield* git(shared, "switch", "-c", "land/old-work");
      const newest = yield* push("second.md", "second\n");
      yield* git(shared, "fetch", "origin");
      assert.deepStrictEqual(yield* readMainFolder(shared, "main"), {
        branch: "land/old-work",
        behind: 1,
      });

      const busy = new GitCommandError({
        operation: "test",
        command: "git checkout",
        cwd: shared,
        detail: "'Fix it' is still working",
      });
      assert.deepStrictEqual(yield* refused(Effect.fail(busy)), ["agent-working", busy.detail]);
      yield* write("README.md", "changed\n");
      yield* write("new.md", "new\n");
      assert.deepStrictEqual(yield* refused(), ["unsaved-files", "README.md, new.md"]);
      assert.strictEqual(yield* git(shared, "branch", "--show-current"), "land/old-work");
      yield* git(shared, "checkout", "--", "README.md");
      yield* fileSystem.remove(path.join(shared, "new.md"));

      assert.deepStrictEqual(yield* putBack(), { ownCommits: 0, problem: null });
      assert.strictEqual(yield* git(shared, "branch", "--show-current"), "main");
      assert.strictEqual(yield* head, newest);

      // Commits on no branch would be gone with the HEAD that holds them.
      yield* git(shared, "checkout", "--detach");
      yield* commit(shared, "--allow-empty", "-m", "on no branch");
      assert.deepStrictEqual(yield* readMainFolder(shared, "main"), { branch: null, behind: 0 });
      assert.deepStrictEqual(yield* refused(), ["loose-commits", "1"]);
      yield* git(shared, "switch", "-c", "rescued");

      // An ignored file the newest version tracks, which Git would replace without a word.
      yield* write(".git/info/exclude", "secret.txt\n");
      yield* write("secret.txt", "mine\n");
      yield* push("secret.txt", "theirs\n");
      const stopped = yield* putBack();
      assert.strictEqual(yield* git(shared, "branch", "--show-current"), "main");
      assert.include(stopped.problem, "secret.txt");
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(shared, "secret.txt")),
        "mine\n",
      );
      yield* fileSystem.remove(path.join(shared, "secret.txt"));

      // A hook that fails after the switch, as one of a missing git-lfs does, is no refusal.
      yield* git(shared, "switch", "rescued");
      const hook = path.join(shared, ".git", "hooks", "post-checkout");
      yield* fileSystem.makeDirectory(path.dirname(hook), { recursive: true });
      yield* fileSystem.writeFileString(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      assert.deepStrictEqual(yield* putBack(), { ownCommits: 0, problem: null });
      assert.strictEqual(yield* head, yield* git(shared, "rev-parse", "origin/main"));
      yield* fileSystem.remove(hook);

      // A branch with commits of its own is switched to and left as it is.
      yield* commit(shared, "--allow-empty", "-m", "never pushed");
      const own = yield* head;
      yield* git(shared, "switch", "rescued");
      assert.deepStrictEqual(yield* putBack(), { ownCommits: 1, problem: null });
      assert.strictEqual(yield* head, own);

      yield* git(shared, "switch", "rescued");
      yield* git(shared, "worktree", "add", path.join(root, "elsewhere"), "main");
      assert.isNull(yield* readMainFolder(path.join(root, "elsewhere"), "other"));
      assert.deepStrictEqual(yield* refused(), [
        "branch-elsewhere",
        yield* fileSystem.realPath(path.join(root, "elsewhere")),
      ]);

      // A submodule is left alone, since Git would replace ignored files in it.
      const library = yield* checkoutOf(root, "library");
      const local = ["-c", "protocol.file.allow=always"];
      const moving = path.join(root, "moving");
      const pushed = Effect.fnUntraced(function* (message: string) {
        yield* commit(other, "-a", "-m", message);
        yield* git(other, "push", "origin", "main");
      });
      yield* git(other, ...local, "submodule", "add", path.join(root, "library-remote.git"), "lib");
      yield* pushed("a submodule");
      yield* git(
        root,
        ...local,
        "clone",
        "--recurse-submodules",
        path.join(root, "app-remote.git"),
        moving,
      );
      yield* git(moving, "switch", "-c", "feature");
      yield* commit(library, "--allow-empty", "-m", "newer");
      yield* git(library, "push", "origin", "main");
      yield* git(path.join(other, "lib"), "pull", "origin", "main");
      yield* pushed("a newer submodule");
      const before = yield* git(path.join(moving, "lib"), "rev-parse", "HEAD");
      const { problem } = yield* putMainFolderBack({
        folder: moving,
        branch: "main",
        checks,
        idle: Effect.void,
      });
      assert.include(problem, "lib");
      assert.strictEqual(yield* git(path.join(moving, "lib"), "rev-parse", "HEAD"), before);

      // A clone of one branch knows no other, and still gets the Project's.
      const single = path.join(root, "single");
      yield* git(shared, "push", "origin", "land/old-work");
      yield* git(
        root,
        "clone",
        "--single-branch",
        "--branch",
        "land/old-work",
        path.join(root, "app-remote.git"),
        single,
      );
      assert.deepStrictEqual(
        yield* putMainFolderBack({ folder: single, branch: "main", checks, idle: Effect.void }),
        { ownCommits: 0, problem: null },
      );
      assert.strictEqual(yield* git(single, "branch", "--show-current"), "main");
    }).pipe(Effect.scoped),
  );
});
