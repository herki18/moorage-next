import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-seed-submodules-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a new worktree takes a submodule's history from the main checkout, and keeps it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "seedSubmodules.test", cwd, args, timeoutMs: 10_000 })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
    const commit = (cwd: string, message: string) =>
      git(cwd, "-c", "user.name=T", "-c", "user.email=t@t.test", "commit", "-qam", message);

    const remote = path.join(root, "library");
    yield* git(root, "init", "-q", "-b", "main", remote);
    yield* fileSystem.writeFileString(path.join(remote, "file.txt"), "one\n");
    yield* git(remote, "add", ".");
    yield* commit(remote, "one");

    const main = path.join(root, "main");
    yield* git(root, "init", "-q", "-b", "main", main);
    // A file URL transfers a pack, as a network remote does; a plain path would hard-link anyway.
    yield* git(main, "submodule", "add", "-q", NodeURL.pathToFileURL(remote).href, "library");
    yield* commit(main, "library");
    yield* git(path.join(main, "library"), "switch", "-qc", "only-here");
    yield* fileSystem.writeFileString(path.join(remote, "file.txt"), "two\n");
    yield* commit(remote, "two");

    const worktree = path.join(root, "worktree");
    const lines: string[] = [];
    yield* driver.createWorktree(
      { cwd: main, path: worktree, refName: "main", newRefName: "thread" },
      {
        submodules: "recursive",
        progress: { onSubmoduleLine: (line) => Effect.sync(() => void lines.push(line)) },
      },
    );

    const library = path.join(worktree, "library");
    assert.isFalse(lines.some((line) => line.startsWith("Cloning into")));
    assert.strictEqual(
      yield* git(library, "rev-parse", "HEAD"),
      yield* git(main, "rev-parse", "HEAD:library"),
    );
    // What a new clone has: the remote's branches as they are now, and none of the main checkout's.
    assert.strictEqual(
      yield* git(library, "for-each-ref", "--format=%(refname) %(objectname)"),
      [
        `refs/remotes/origin/HEAD ${yield* git(remote, "rev-parse", "HEAD")}`,
        `refs/remotes/origin/main ${yield* git(remote, "rev-parse", "HEAD")}`,
      ].join("\n"),
    );
    assert.strictEqual(yield* git(worktree, "status", "--porcelain"), "");

    // A partial clone lacks files that only its remote has.
    const modules = path.join(main, ".git", "modules");
    yield* git(path.join(modules, "library"), "config", "remote.origin.promisor", "true");
    const partial = path.join(root, "partial");
    yield* driver.createWorktree(
      { cwd: main, path: partial, refName: "main", newRefName: "partial" },
      {
        submodules: "recursive",
        progress: { onSubmoduleLine: (line) => Effect.sync(() => void lines.push(line)) },
      },
    );
    assert.isTrue(lines.some((line) => line.startsWith("Cloning into")));

    yield* fileSystem.remove(modules, { recursive: true });
    yield* git(library, "fsck", "--full");
    assert.strictEqual(yield* git(library, "status", "--porcelain"), "");

    // Nothing to take it from any more: Git clones it, as it always did.
    const second = path.join(root, "second");
    yield* driver.createWorktree({ cwd: main, path: second, refName: "main", newRefName: "other" });
    assert.isTrue(yield* fileSystem.exists(path.join(second, "library", "file.txt")));
  }).pipe(
    (effect) =>
      Effect.flatMap(HostProcess.Environment, (env) =>
        effect.pipe(
          Effect.provideService(HostProcess.Environment, { ...env, GIT_ALLOW_PROTOCOL: "file" }),
        ),
      ),
    Effect.scoped,
    Effect.provide(layerTest),
  ),
);
