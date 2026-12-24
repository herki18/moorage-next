import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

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

describe("WorkBranchMerges", () => {
  it.effect(
    "counts a landing as merged only once its commit is pushed to the Project's branch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const products = yield* ProductStore.ProductStore;
          const store = yield* WorkStore.WorkStore;
          const run = (cwd: string, args: ReadonlyArray<string>) =>
            git
              .execute({ operation: "WorkBranchMerges.test", cwd, args })
              .pipe(Effect.map((result) => result.stdout.trim()));

          const root = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-branch-" });
          const remote = `${root}/remote.git`;
          const work = `${root}/work`;
          yield* run(root, ["init", "--bare", "-q", "-b", "main", remote]);
          yield* run(root, ["clone", "-q", remote, work]);
          yield* run(work, [...AUTHOR, "commit", "-q", "--allow-empty", "-m", "first"]);
          yield* run(work, ["push", "-q", "origin", "main"]);
          yield* run(work, ["switch", "-q", "-c", "side"]);
          yield* run(work, [...AUTHOR, "commit", "-q", "--allow-empty", "-m", "the fix"]);
          const fix = yield* run(work, ["rev-parse", "HEAD"]);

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
          yield* store.decide(
            { number: bug.number, expectedRevision: 1, decision: "accept" },
            PERSON,
          );
          yield* store.recordLanding({ number: bug.number, line: 1, commit: fix }, AGENT);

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
          const state = Effect.map(store.get(bug.number), ({ item }) => item.state);

          yield* check(false);
          assert.strictEqual(yield* state, "in_progress", "a commit only on a side branch");

          yield* run(work, ["switch", "-q", "main"]);
          yield* run(work, [...AUTHOR, "merge", "-q", "--no-ff", "-m", "merge", "side"]);
          yield* check(false);
          assert.strictEqual(yield* state, "in_progress", "merged into main but not pushed");

          yield* run(work, ["push", "-q", "origin", "main"]);
          yield* check(false);
          const merged = (yield* store.get(bug.number)).item;
          assert.strictEqual(merged.state, "landed");
          assert.deepInclude(merged.timeline.at(-1), {
            fact: {
              kind: "commit",
              reference: `https://github.com/example/wayfarer-app/commit/${fix}`,
            },
          });
        }),
      ).pipe(Effect.provide(layer)),
  );
});
