import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as WorkBranchMerges from "./WorkBranchMerges.ts";
import * as WorkDatabase from "./WorkDatabase.ts";
import * as WorkStore from "./WorkStore.ts";

const layer = Layer.mergeAll(
  WorkStore.layer.pipe(Layer.provide(WorkDatabase.layerMemory)),
  GitVcsDriver.layer,
).pipe(
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-branch-test-" }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeCrypto.layerSecureRandom),
      ),
    ),
  ),
);

const PERSON: MoorageWorkActor = { type: "person", name: null };
const AGENT: MoorageWorkActor = { type: "agent", name: "Builder" };
const AUTHOR = ["-c", "user.name=Builder", "-c", "user.email=builder@example.invalid"];

/** A pushed clone whose repository only has `branch`, and an accepted Bug of its Project. */
const setup = Effect.fnUntraced(function* (branch: string) {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const products = yield* ProductStore.ProductStore;
  const store = yield* WorkStore.WorkStore;
  const runIn = (cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "WorkBranchMerges.test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-branch-" });
  const remote = `${root}/remote.git`;
  const work = `${root}/work`;
  const run = (...args: ReadonlyArray<string>) => runIn(work, args);
  const commit = (message: string) =>
    run(...AUTHOR, "commit", "-q", "--allow-empty", "-m", message).pipe(
      Effect.andThen(run("rev-parse", "HEAD")),
    );
  yield* runIn(root, ["init", "--bare", "-q", "-b", branch, remote]);
  yield* runIn(root, ["clone", "-q", remote, work]);
  yield* commit("first");
  yield* run("push", "-q", "origin", branch);
  yield* run("remote", "set-head", "origin", branch);

  const product = yield* products.addProduct({ name: "Wayfarer", areas: [] });
  yield* products.addProject({
    product: product.slug,
    repository: "github.com/example/wayfarer-app",
    branch: "main",
  });
  const bug = yield* store.create(
    {
      project: "wayfarer-app",
      kind: "bug",
      title: "Links never end",
      requirements: [{ text: "Links end.", deferred: false }],
      acceptance: [{ text: "An old link fails.", covers: [1] }],
    },
    PERSON,
  );
  yield* store.decide({ number: bug.number, expectedRevision: 1, decision: "accept" }, PERSON);
  const check = yield* WorkBranchMerges.makeCheck({
    store,
    products,
    checkouts: Effect.succeed([
      {
        cwd: work,
        identity: {
          canonicalKey: "github.com/example/wayfarer-app",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@github.com:example/wayfarer-app.git",
          },
        },
      },
    ]),
  });
  return {
    run,
    commit,
    check,
    land: (sha: string) => store.recordLanding({ number: bug.number, line: 1, commit: sha }, AGENT),
    item: Effect.map(store.get(bug.number), ({ item }) => item),
  };
});

describe("WorkBranchMerges", () => {
  it.effect(
    "counts a landing as merged only once its commit is pushed to the Project's branch",
    () =>
      Effect.gen(function* () {
        const { run, commit, check, land, item } = yield* setup("main");
        yield* run("switch", "-q", "-c", "side");
        const fix = yield* commit("the fix");
        yield* land(fix);
        yield* check(false);
        assert.strictEqual((yield* item).state, "in_progress", "a commit only on a side branch");

        yield* run("switch", "-q", "main");
        yield* run(...AUTHOR, "merge", "-q", "--no-ff", "-m", "merge", "side");
        yield* check(false);
        assert.strictEqual((yield* item).state, "in_progress", "merged into main but not pushed");

        yield* run("push", "-q", "origin", "main");
        yield* check(false);
        const merged = yield* item;
        assert.strictEqual(merged.state, "landed");
        assert.deepInclude(merged.timeline.at(-1), {
          fact: {
            kind: "commit",
            reference: `https://github.com/example/wayfarer-app/commit/${fix}`,
          },
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("reads the repository's own default branch when the Project's is not in it", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const { run, commit, check, land, item } = yield* setup("master");
      yield* land(yield* commit("the fix"));
      yield* check(false);
      assert.strictEqual((yield* item).state, "in_progress", "not pushed yet");
      yield* run("push", "-q", "origin", "master");
      yield* check(false);
      assert.strictEqual((yield* item).state, "landed");
      assert.deepStrictEqual(warnings, [
        [
          "A Project's branch is not in its repository",
          { repository: "github.com/example/wayfarer-app", branch: "main", used: "master" },
        ],
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
  });
});
