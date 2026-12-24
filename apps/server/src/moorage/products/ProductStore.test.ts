import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ProductsDatabase from "./ProductsDatabase.ts";
import * as ProductStore from "./ProductStore.ts";
import Migration0001 from "./migrations/001_Products.ts";
import Migration0002 from "./migrations/002_DefaultCheckouts.ts";
import Migration0003 from "./migrations/003_ForgottenCheckouts.ts";
import Migration0004 from "./migrations/004_NoDefaultCheckout.ts";

const layer = ProductStore.layer.pipe(
  Layer.provide(ProductsDatabase.layerMemory),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-products-test-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

describe("ProductStore", () => {
  it.effect("refuses a repository another Product has, however it is written", () =>
    Effect.gen(function* () {
      const store = yield* ProductStore.ProductStore;
      const wayfarer = yield* store.addProduct({ name: "Wayfarer" });
      const lantern = yield* store.addProduct({ name: "Lantern" });
      yield* store.addProject({ product: wayfarer.slug, repository: "github.com/example/app" });
      const refused = yield* store
        .addProject({ product: lantern.slug, repository: "git@github.com:Example/App.git" })
        .pipe(Effect.flip);
      assert.strictEqual(
        refused.message,
        "The product Wayfarer already has this repository, as App.",
      );
      const sameName = yield* store.addProduct({ name: "wayfarer" }).pipe(Effect.flip);
      assert.deepInclude(sameName, { _tag: "MoorageProductRejectedError", reason: "name-taken" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never overwrites a change made meanwhile, and removes only the list's own rows", () =>
    Effect.gen(function* () {
      const store = yield* ProductStore.ProductStore;
      const product = yield* store.addProduct({ name: "Wayfarer" });
      const project = yield* store.addProject({
        product: product.slug,
        repository: "github.com/example/app",
      });
      yield* store.changeProject({ slug: project.slug, expectedRevision: 1, name: "Mine" });
      const stale = yield* store
        .changeProject({ slug: project.slug, expectedRevision: 1, name: "Theirs" })
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "MoorageProductChangedError");
      assert.strictEqual((yield* store.list).products[0]!.projects[0]!.name, "Mine");

      const staleRemove = yield* store
        .removeProduct({ slug: product.slug, expectedRevision: 2 })
        .pipe(Effect.flip);
      assert.strictEqual(staleRemove._tag, "MoorageProductChangedError");
      yield* store.removeProduct({ slug: product.slug, expectedRevision: 1 });
      assert.deepStrictEqual((yield* store.list).products, []);
      // The repository is free again once its Project is gone.
      const again = yield* store.addProduct({ name: "Wayfarer" });
      const back = yield* store.addProject({
        product: again.slug,
        repository: "github.com/example/app",
      });
      // Skills and Work Items hang on the short name: a Product gets it back with its name, a
      // Project only with its repository.
      assert.strictEqual(again.slug, product.slug);
      assert.strictEqual(back.slug, project.slug);
      yield* store.removeProject({ slug: back.slug, expectedRevision: back.revision });
      const other = yield* store.addProject({
        product: again.slug,
        repository: "github.com/another/app",
      });
      assert.notStrictEqual(other.slug, project.slug);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps the first checkout claimed on each computer as its default", () =>
    Effect.gen(function* () {
      const store = yield* ProductStore.ProductStore;
      const product = yield* store.addProduct({ name: "Wayfarer" });
      const project = yield* store.addProject({
        product: product.slug,
        repository: "github.com/example/app",
      });
      const checkout = (environment: string, id: string) => ({
        environmentId: EnvironmentId.make(environment),
        projectId: ProjectId.make(id),
        workspaceRoot: `/code/${id}`,
      });
      const gone = checkout("linux", "gone");
      assert.deepStrictEqual(
        yield* store.claimDefaultCheckout({ project: project.slug, checkout: gone }),
        gone,
      );
      // A claim that changes nothing tells no app to read the list again.
      const revision = (yield* store.list).revision;
      assert.deepStrictEqual(
        yield* store.claimDefaultCheckout({
          project: project.slug,
          checkout: checkout("linux", "app-2"),
        }),
        gone,
      );
      assert.strictEqual((yield* store.list).revision, revision);
      // A default whose T3 Code project was removed gives way to the one that replaces it.
      const first = checkout("linux", "app");
      assert.deepStrictEqual(
        yield* store.claimDefaultCheckout({
          project: project.slug,
          checkout: first,
          replaces: gone.projectId,
        }),
        first,
      );
      assert.deepStrictEqual(
        yield* store.claimDefaultCheckout({
          project: project.slug,
          checkout: checkout("linux", "app-2"),
          replaces: gone.projectId,
        }),
        first,
      );
      const windows = checkout("windows", "app");
      yield* store.claimDefaultCheckout({ project: project.slug, checkout: windows });
      assert.deepStrictEqual((yield* store.list).products[0]!.projects[0]!.defaultCheckouts, [
        first,
        windows,
      ]);
      // Removing the Project takes its defaults with it, so a new one starts with none.
      yield* store.removeProject({ slug: project.slug, expectedRevision: 1 });
      const again = yield* store.addProject({
        product: product.slug,
        repository: "github.com/example/app",
      });
      assert.deepStrictEqual((yield* store.list).products[0]!.projects[0]!.defaultCheckouts, []);
      assert.strictEqual(again.slug, project.slug);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "lets a person choose a computer's default, and forget a checkout and bring it back",
    () =>
      Effect.gen(function* () {
        const store = yield* ProductStore.ProductStore;
        const product = yield* store.addProduct({ name: "Wayfarer" });
        const project = yield* store.addProject({
          product: product.slug,
          repository: "github.com/example/app",
        });
        const checkout = (id: string) => ({
          environmentId: EnvironmentId.make("linux"),
          projectId: ProjectId.make(id),
          workspaceRoot: `/code/${id}`,
        });
        const ref = ({ environmentId, projectId }: ReturnType<typeof checkout>) => ({
          environmentId,
          projectId,
        });
        const listed = Effect.map(store.list, (list) => list.products[0]!.projects[0]!);
        const claim = (id: string, made?: true) =>
          store.claimDefaultCheckout({
            project: project.slug,
            checkout: checkout(id),
            ...(made ? { made } : {}),
          });
        yield* claim("app");
        // A choice is not first-wins: it replaces the default the computer had.
        yield* store.chooseDefaultCheckout({ project: project.slug, checkout: checkout("app-2") });
        assert.deepStrictEqual((yield* listed).defaultCheckouts, [checkout("app-2")]);

        // Forgetting the default is choosing none there: a found checkout does not take its place.
        yield* store.forgetCheckout({ project: project.slug, checkout: ref(checkout("app-2")) });
        const forgot = yield* listed;
        assert.deepStrictEqual(forgot.defaultCheckouts, []);
        assert.deepStrictEqual(forgot.noDefaultOn, [EnvironmentId.make("linux")]);
        assert.deepStrictEqual(forgot.forgottenCheckouts, [ref(checkout("app-2"))]);
        assert.strictEqual(yield* claim("app"), null);
        // A claim that reaches the server after its checkout was forgotten never counts.
        assert.strictEqual(yield* claim("app-2", true), null);
        // Forgetting it again changes nothing, so no app is told the list changed.
        const revision = (yield* store.list).revision;
        yield* store.forgetCheckout({ project: project.slug, checkout: ref(checkout("app-2")) });
        assert.strictEqual((yield* store.list).revision, revision);

        // A checkout made there ends the choice of none.
        assert.deepStrictEqual(yield* claim("app-4", true), checkout("app-4"));
        assert.deepStrictEqual((yield* listed).noDefaultOn, []);
        // Forgetting one that is not the default keeps the default.
        yield* store.forgetCheckout({ project: project.slug, checkout: ref(checkout("app-3")) });
        assert.deepStrictEqual((yield* listed).defaultCheckouts, [checkout("app-4")]);

        yield* store.bringBackCheckout({ project: project.slug, checkout: ref(checkout("app-3")) });
        // Choosing a forgotten checkout brings it back too.
        yield* store.chooseDefaultCheckout({ project: project.slug, checkout: checkout("app-2") });
        assert.deepStrictEqual((yield* listed).forgottenCheckouts, []);
        assert.deepStrictEqual((yield* listed).defaultCheckouts, [checkout("app-2")]);

        // Another way of writing the repository keeps its folders; another repository's are none.
        const change = (repository: string) =>
          Effect.flatMap(listed, ({ revision }) =>
            store.changeProject({ slug: project.slug, expectedRevision: revision, repository }),
          );
        const { repository } = yield* listed;
        assert.deepStrictEqual((yield* change(`https://${repository}.git`)).defaultCheckouts, [
          checkout("app-2"),
        ]);
        assert.deepStrictEqual(
          (yield* change("ssh://git@example.test:2222/o/moved.git")).defaultCheckouts,
          [],
        );
        assert.strictEqual((yield* listed).repository, "ssh://git@example.test:2222/o/moved.git");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps each computer's default when an older database lets a default be none", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      const steps = {
        "1_Products": Migration0001,
        "2_DefaultCheckouts": Migration0002,
        "3_ForgottenCheckouts": Migration0003,
      };
      const migrate = (loader: Record<string, typeof Migration0001>) =>
        Migrator.make({})({
          loader: Migrator.fromRecord(loader),
          table: "moorage_products_migrations",
        });
      yield* migrate(steps);
      yield* sql`INSERT INTO products (slug, name, name_key) VALUES ('wayfarer', 'Wayfarer', 'wayfarer')`;
      yield* sql`
        INSERT INTO projects (slug, product_slug, name, repository, repository_key, branch, setup, checks)
        VALUES ('app', 'wayfarer', 'App', 'github.com/example/app', 'github.com/example/app', 'main', '', '')
      `;
      yield* sql`
        INSERT INTO default_checkouts (project_slug, environment_id, project_id, workspace_root)
        VALUES ('app', 'linux', 'app-1', '/code/app')
      `;

      yield* migrate({ ...steps, "4_NoDefaultCheckout": Migration0004 });
      const kept = () => sql`SELECT * FROM default_checkouts`;
      assert.deepStrictEqual(yield* kept(), [
        {
          project_slug: "app",
          environment_id: "linux",
          project_id: "app-1",
          workspace_root: "/code/app",
        },
      ]);
      yield* sql`DELETE FROM products WHERE slug = 'wayfarer'`;
      assert.deepStrictEqual(yield* kept(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
