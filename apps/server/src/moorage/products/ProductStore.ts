import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageAddProductInput,
  type MoorageAddProjectInput,
  type MoorageChangeProductInput,
  type MoorageChangeProjectInput,
  type MoorageCheckoutInput,
  type MoorageCheckoutRef,
  type MoorageChooseDefaultCheckoutInput,
  type MoorageClaimDefaultCheckoutInput,
  type MoorageDefaultCheckout,
  type MoorageProduct,
  MoorageProductChangedError,
  MoorageProductNotFoundError,
  MoorageProductRejectedError,
  type MoorageProductsChange,
  type MoorageProductsList,
  MoorageProductsUnavailableError,
  type MoorageProject,
  type MoorageRemoveInput,
} from "@t3tools/contracts/moorageProducts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { onListsReplaced } from "../backups/listsReplaced.ts";
import * as ProductsDatabase from "./ProductsDatabase.ts";
import { repositoryKey, repositoryLabel } from "./repository.ts";

type ChangeError =
  | MoorageProductNotFoundError
  | MoorageProductChangedError
  | MoorageProductRejectedError
  | MoorageProductsUnavailableError;

/** The Products and Projects every app shows. Removing one never touches a repository or folder. */
export class ProductStore extends Context.Service<
  ProductStore,
  {
    readonly list: Effect.Effect<MoorageProductsList, MoorageProductsUnavailableError>;
    /** The Project with this repository key, as `checkoutKey` writes one; null where none has it. */
    readonly projectOfRepository: (
      key: string,
    ) => Effect.Effect<MoorageProject | null, MoorageProductsUnavailableError>;
    /**
     * Names the job of main server, which this server has because it keeps Products. It is the same
     * for good, also when the job moves to another computer with this storage.
     */
    readonly mainServerId: Effect.Effect<string, MoorageProductsUnavailableError>;
    /** How much is kept here, and since when there are such lists, in epoch milliseconds. */
    readonly size: Effect.Effect<
      { readonly products: number; readonly more: number; readonly since: number },
      MoorageProductsUnavailableError
    >;
    /** The state on subscribing, then one event after each change. */
    readonly changes: Stream.Stream<MoorageProductsChange, MoorageProductsUnavailableError>;
    readonly addProduct: (
      input: MoorageAddProductInput,
    ) => Effect.Effect<MoorageProduct, ChangeError>;
    readonly changeProduct: (
      input: MoorageChangeProductInput,
    ) => Effect.Effect<MoorageProduct, ChangeError>;
    readonly removeProduct: (input: MoorageRemoveInput) => Effect.Effect<void, ChangeError>;
    readonly addProject: (
      input: MoorageAddProjectInput,
    ) => Effect.Effect<MoorageProject, ChangeError>;
    readonly changeProject: (
      input: MoorageChangeProjectInput,
    ) => Effect.Effect<MoorageProject, ChangeError>;
    readonly removeProject: (input: MoorageRemoveInput) => Effect.Effect<void, ChangeError>;
    /**
     * The first checkout claimed on a computer stays its default; the answer is the one kept. A
     * forgotten checkout is never claimed, nor a found one where the person chose no default.
     */
    readonly claimDefaultCheckout: (
      input: MoorageClaimDefaultCheckoutInput,
    ) => Effect.Effect<MoorageDefaultCheckout | null, ChangeError>;
    /** The person's choice: replaces whatever default the computer had, and brings it back. */
    readonly chooseDefaultCheckout: (
      input: MoorageChooseDefaultCheckoutInput,
    ) => Effect.Effect<MoorageDefaultCheckout, ChangeError>;
    /**
     * Stops the checkout counting as the Project's, and as its computer's default. Only this list
     * changes: the T3 Code project, its folder and its threads stay as they are.
     */
    readonly forgetCheckout: (input: MoorageCheckoutInput) => Effect.Effect<void, ChangeError>;
    readonly bringBackCheckout: (input: MoorageCheckoutInput) => Effect.Effect<void, ChangeError>;
  }
>()("t3/moorage/products/ProductStore") {}

interface ProductRow {
  readonly slug: string;
  readonly name: string;
  readonly areas_json: string;
  readonly revision: number;
}

interface ProjectRow {
  readonly slug: string;
  readonly product_slug: string;
  readonly name: string;
  readonly repository: string;
  readonly repository_key: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
  readonly revision: number;
}

interface DefaultCheckoutRow {
  readonly project_slug: string;
  readonly environment_id: string;
  /** Null where the person chose no default. */
  readonly project_id: string | null;
  readonly workspace_root: string | null;
}

interface ForgottenCheckoutRow {
  readonly project_slug: string;
  readonly environment_id: string;
  readonly project_id: string;
}

const checkoutRefOf = (row: ForgottenCheckoutRow): MoorageCheckoutRef => ({
  environmentId: EnvironmentId.make(row.environment_id),
  projectId: ProjectId.make(row.project_id),
});

const defaultCheckoutOf = (row: DefaultCheckoutRow | undefined): MoorageDefaultCheckout | null =>
  row?.project_id == null || row.workspace_root === null
    ? null
    : {
        environmentId: EnvironmentId.make(row.environment_id),
        projectId: ProjectId.make(row.project_id),
        workspaceRoot: row.workspace_root,
      };

const AreasJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeAreas = Schema.encodeSync(AreasJson);
const decodeAreas = Schema.decodeSync(AreasJson);

const MAX_SLUG_LENGTH = 120;

// SQLite lower-cases ASCII only, so a name is folded here.
const folded = (text: string) => text.normalize("NFC").toLowerCase();

const slugOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

/** `wayfarer-app` becomes Wayfarer App. */
const nameOfRepository = (label: string) =>
  (label.split("/").pop() || "project")
    .replace(/[-_.]+/g, " ")
    .trim()
    .replace(/(^|\s)\p{Ll}/gu, (letter) => letter.toUpperCase());

const projectOf = (
  row: ProjectRow,
  defaults: ReadonlyArray<DefaultCheckoutRow> = [],
  forgotten: ReadonlyArray<ForgottenCheckoutRow> = [],
): MoorageProject => ({
  slug: row.slug,
  name: row.name,
  product: row.product_slug,
  repository: row.repository,
  branch: row.branch,
  setup: row.setup,
  checks: row.checks,
  defaultCheckouts: defaults
    .filter((entry) => entry.project_slug === row.slug)
    .flatMap((entry) => defaultCheckoutOf(entry) ?? []),
  noDefaultOn: defaults
    .filter((entry) => entry.project_slug === row.slug && entry.project_id === null)
    .map((entry) => EnvironmentId.make(entry.environment_id)),
  forgottenCheckouts: forgotten
    .filter((entry) => entry.project_slug === row.slug)
    .map(checkoutRefOf),
  revision: row.revision,
});

const rejected = (
  reason: MoorageProductRejectedError["reason"],
  kind: "product" | "project",
  more: {
    readonly taken?: string;
    readonly holder?: { readonly product: string; readonly project: string };
  } = {},
) => new MoorageProductRejectedError({ reason, kind, ...more });

const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
  new MoorageProductsUnavailableError({ operation, cause });

const make = Effect.gen(function* () {
  const { sql } = yield* ProductsDatabase.ProductsDatabase;
  // Sliding: an app that reads slowly needs only the newest state.
  const changed = yield* Effect.acquireRelease(
    PubSub.sliding<MoorageProductsChange>(1),
    PubSub.shutdown,
  );

  const listRevision = sql<{ readonly list_revision: number }>`
    SELECT list_revision FROM products_state
  `.pipe(Effect.map(([row]) => row!.list_revision));
  yield* onListsReplaced(
    listRevision.pipe(
      Effect.flatMap((revision) => PubSub.publish(changed, { revision })),
      Effect.ignore({ log: true }),
    ),
  );

  /** Commits, then tells the apps that the list changed, unless `body` says it changed nothing. */
  const committingIf = <A, E, R>(
    body: Effect.Effect<{ readonly value: A; readonly changed: boolean }, E, R>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const result = yield* body;
          if (!result.changed) return { value: result.value, revision: null };
          const [row] = yield* sql<{ readonly list_revision: number }>`
            UPDATE products_state SET list_revision = list_revision + 1 RETURNING list_revision
          `;
          return { value: result.value, revision: row!.list_revision };
        }),
      )
      .pipe(
        Effect.tap(({ revision }) =>
          revision === null ? Effect.void : PubSub.publish(changed, { revision }),
        ),
        Effect.map(({ value }) => value),
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("write")(cause))),
        Effect.uninterruptible,
      );
  const committing = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    committingIf(Effect.map(body, (value) => ({ value, changed: true })));

  const productRow = (slug: string) =>
    sql<ProductRow>`
      SELECT slug, name, areas_json, revision FROM products WHERE slug = ${slug}
    `.pipe(Effect.map(([row]) => row));
  const projectRow = (slug: string) =>
    sql<ProjectRow>`SELECT * FROM projects WHERE slug = ${slug}`.pipe(Effect.map(([row]) => row));

  const productOf = Effect.fnUntraced(function* (row: ProductRow) {
    const projects = yield* sql<ProjectRow>`
      SELECT * FROM projects WHERE product_slug = ${row.slug} ORDER BY rowid
    `;
    const defaults = yield* sql<DefaultCheckoutRow>`
      SELECT c.* FROM default_checkouts c JOIN projects p ON p.slug = c.project_slug
      WHERE p.product_slug = ${row.slug} ORDER BY c.rowid
    `;
    const forgotten = yield* sql<ForgottenCheckoutRow>`
      SELECT f.* FROM forgotten_checkouts f JOIN projects p ON p.slug = f.project_slug
      WHERE p.product_slug = ${row.slug} ORDER BY f.rowid
    `;
    return {
      slug: row.slug,
      name: row.name,
      areas: decodeAreas(row.areas_json),
      projects: projects.map((project) => projectOf(project, defaults, forgotten)),
      revision: row.revision,
    } satisfies MoorageProduct;
  });

  /** The first of `base`, `base-2`, `base-3`… that `taken` says is free. */
  const freeSlug = Effect.fnUntraced(function* (
    base: string,
    taken: (slug: string) => Effect.Effect<boolean, SqlError.SqlError>,
  ) {
    for (let n = 1; ; n += 1) {
      const suffix = n === 1 ? "" : `-${n}`;
      const slug = `${base.slice(0, MAX_SLUG_LENGTH - suffix.length)}${suffix}`;
      if (!(yield* taken(slug))) return slug;
    }
  });

  /** Also when a removed Project had it: its instructions wait there for its repository. */
  const projectSlugTaken = (slug: string) =>
    sql`
      SELECT slug FROM projects WHERE slug = ${slug}
      UNION ALL
      SELECT slug FROM removed_slugs WHERE kind = 'project' AND slug = ${slug}
    `.pipe(Effect.map((rows) => rows.length > 0));

  /** The slug the repository's removed Project had, free again for this one. */
  const returningSlug = (key: string) =>
    sql<{ readonly slug: string }>`
      DELETE FROM removed_slugs WHERE rowid = (
        SELECT MAX(rowid) FROM removed_slugs WHERE kind = 'project' AND repository_key = ${key}
      )
      RETURNING slug
    `.pipe(Effect.map(([row]) => row?.slug));

  const checkedName = Effect.fnUntraced(function* (
    name: string,
    kind: "product" | "project",
    ownSlug?: string,
  ) {
    if (name === "") return yield* rejected("name-empty", kind);
    if (kind === "project") return name;
    const [other] = yield* sql<{ readonly slug: string }>`
      SELECT slug FROM products WHERE name_key = ${folded(name)}
    `;
    if (other !== undefined && other.slug !== ownSlug)
      return yield* rejected("name-taken", kind, { taken: name });
    return name;
  });

  /** The label and key of a repository no other Project has. */
  const checkedRepository = Effect.fnUntraced(function* (written: string, ownSlug?: string) {
    const key = repositoryKey(written);
    if (key === null) return yield* rejected("repository-invalid", "project");
    const [holder] = yield* sql<{
      readonly slug: string;
      readonly name: string;
      readonly product: string;
    }>`
      SELECT p.slug, p.name, d.name AS product
      FROM projects p JOIN products d ON d.slug = p.product_slug
      WHERE p.repository_key = ${key}
    `;
    if (holder !== undefined && holder.slug !== ownSlug)
      return yield* rejected("repository-taken", "project", {
        holder: { product: holder.product, project: holder.name },
      });
    return { label: repositoryLabel(written), key };
  });

  const checkedBranch = (branch: string) =>
    branch === "" ? Effect.fail(rejected("branch-empty", "project")) : Effect.succeed(branch);

  const existing = Effect.fnUntraced(function* <Row extends { readonly revision: number }>(
    kind: "product" | "project",
    slug: string,
    row: Row | undefined,
    expectedRevision?: number,
  ) {
    if (row === undefined) return yield* new MoorageProductNotFoundError({ kind, slug });
    if (expectedRevision !== undefined && row.revision !== expectedRevision)
      return yield* new MoorageProductChangedError({ kind, slug });
    return row;
  });

  const list: ProductStore["Service"]["list"] = sql
    .withTransaction(
      Effect.gen(function* () {
        const revision = yield* listRevision;
        const rows = yield* sql<ProductRow>`
          SELECT slug, name, areas_json, revision FROM products ORDER BY rowid
        `;
        const products = yield* Effect.forEach(rows, productOf);
        return { products, revision };
      }),
    )
    .pipe(Effect.mapError(unavailable("read")), Effect.withSpan("ProductStore.list"));

  const projectOfRepository = Effect.fn("ProductStore.projectOfRepository")((key: string) =>
    sql<ProjectRow>`SELECT * FROM projects WHERE repository_key = ${key}`.pipe(
      Effect.map(([row]) => (row === undefined ? null : projectOf(row))),
      Effect.mapError(unavailable("read")),
    ),
  );

  const changes: ProductStore["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the read, so a change in between is not missed.
      const subscription = yield* PubSub.subscribe(changed);
      const revision = yield* listRevision;
      return Stream.concat(Stream.make({ revision }), Stream.fromSubscription(subscription));
    }).pipe(Effect.mapError(unavailable("read"))),
  );

  const addProduct = Effect.fn("ProductStore.addProduct")((input: MoorageAddProductInput) =>
    committing(
      Effect.gen(function* () {
        const name = yield* checkedName(input.name, "product");
        const slug = yield* freeSlug(slugOf(name) || "product", (slug) =>
          productRow(slug).pipe(Effect.map((row) => row !== undefined)),
        );
        yield* sql`
          INSERT INTO products ${sql.insert({
            slug,
            name,
            name_key: folded(name),
            areas_json: encodeAreas(input.areas ?? []),
          })}
        `;
        return yield* productOf((yield* productRow(slug))!);
      }),
    ),
  );

  const changeProduct = Effect.fn("ProductStore.changeProduct")(
    (input: MoorageChangeProductInput) =>
      committing(
        Effect.gen(function* () {
          const row = yield* existing(
            "product",
            input.slug,
            yield* productRow(input.slug),
            input.expectedRevision,
          );
          const name =
            input.name === undefined
              ? row.name
              : yield* checkedName(input.name, "product", input.slug);
          yield* sql`
            UPDATE products SET
              name = ${name},
              name_key = ${folded(name)},
              areas_json = ${input.areas === undefined ? row.areas_json : encodeAreas(input.areas)},
              revision = revision + 1
            WHERE slug = ${input.slug}
          `;
          return yield* productOf((yield* productRow(input.slug))!);
        }),
      ),
  );

  const removeProduct = Effect.fn("ProductStore.removeProduct")((input: MoorageRemoveInput) =>
    committing(
      Effect.gen(function* () {
        yield* existing(
          "product",
          input.slug,
          yield* productRow(input.slug),
          input.expectedRevision,
        );
        yield* sql`DELETE FROM projects WHERE product_slug = ${input.slug}`;
        yield* sql`DELETE FROM products WHERE slug = ${input.slug}`;
      }),
    ),
  );

  const addProject = Effect.fn("ProductStore.addProject")((input: MoorageAddProjectInput) =>
    committing(
      Effect.gen(function* () {
        yield* existing("product", input.product, yield* productRow(input.product));
        const repository = yield* checkedRepository(input.repository);
        const name = yield* checkedName(
          input.name ?? nameOfRepository(repository.label),
          "project",
        );
        const branch = yield* checkedBranch(input.branch ?? "main");
        // `all` is the scope over every Project, and a Product's scope starts with `~`.
        const base = slugOf(repository.key.split("/").pop() ?? "");
        const slug =
          (yield* returningSlug(repository.key)) ??
          (yield* freeSlug(base === "" || base === "all" ? "project" : base, projectSlugTaken));
        yield* sql`
          INSERT INTO projects ${sql.insert({
            slug,
            product_slug: input.product,
            name,
            repository: repository.label,
            repository_key: repository.key,
            branch,
            setup: input.setup ?? "",
            checks: input.checks ?? "",
          })}
        `;
        return projectOf((yield* projectRow(slug))!);
      }),
    ),
  );

  const changeProject = Effect.fn("ProductStore.changeProject")(
    (input: MoorageChangeProjectInput) =>
      committing(
        Effect.gen(function* () {
          const row = yield* existing(
            "project",
            input.slug,
            yield* projectRow(input.slug),
            input.expectedRevision,
          );
          if (input.product !== undefined)
            yield* existing("product", input.product, yield* productRow(input.product));
          const repository =
            input.repository === undefined
              ? { label: row.repository, key: undefined }
              : yield* checkedRepository(input.repository, input.slug);
          const name =
            input.name === undefined ? row.name : yield* checkedName(input.name, "project");
          const branch =
            input.branch === undefined ? row.branch : yield* checkedBranch(input.branch);
          yield* sql`
            UPDATE projects SET
              product_slug = ${input.product ?? row.product_slug},
              name = ${name},
              repository = ${repository.label},
              repository_key = COALESCE(${repository.key ?? null}, repository_key),
              branch = ${branch},
              setup = ${input.setup ?? row.setup},
              checks = ${input.checks ?? row.checks},
              revision = revision + 1
            WHERE slug = ${input.slug}
          `;
          // The folders kept for it hold the old repository, so a thread would start in that one.
          if (repository.key !== undefined && repository.key !== row.repository_key) {
            yield* sql`DELETE FROM default_checkouts WHERE project_slug = ${input.slug}`;
            yield* sql`DELETE FROM forgotten_checkouts WHERE project_slug = ${input.slug}`;
          }
          const defaults = yield* sql<DefaultCheckoutRow>`
            SELECT * FROM default_checkouts WHERE project_slug = ${input.slug} ORDER BY rowid
          `;
          const forgotten = yield* sql<ForgottenCheckoutRow>`
            SELECT * FROM forgotten_checkouts WHERE project_slug = ${input.slug} ORDER BY rowid
          `;
          return projectOf((yield* projectRow(input.slug))!, defaults, forgotten);
        }),
      ),
  );

  const removeProject = Effect.fn("ProductStore.removeProject")((input: MoorageRemoveInput) =>
    committing(
      Effect.gen(function* () {
        yield* existing(
          "project",
          input.slug,
          yield* projectRow(input.slug),
          input.expectedRevision,
        );
        yield* sql`DELETE FROM projects WHERE slug = ${input.slug}`;
      }),
    ),
  );

  const forgottenRow = (project: string, checkout: MoorageCheckoutRef) =>
    sql`
      SELECT project_id FROM forgotten_checkouts
      WHERE project_slug = ${project}
        AND environment_id = ${checkout.environmentId}
        AND project_id = ${checkout.projectId}
    `;

  const keptDefault = (project: string, environmentId: string) =>
    sql<DefaultCheckoutRow>`
      SELECT * FROM default_checkouts
      WHERE project_slug = ${project} AND environment_id = ${environmentId}
    `.pipe(Effect.map(([row]) => row));

  const claimDefaultCheckout = Effect.fn("ProductStore.claimDefaultCheckout")(function* (
    input: MoorageClaimDefaultCheckoutInput,
  ) {
    const { checkout } = input;
    // Decided inside the transaction, so a claim that lost a race changes nothing and tells no one.
    return yield* committingIf(
      Effect.gen(function* () {
        yield* existing("project", input.project, yield* projectRow(input.project));
        const kept = yield* keptDefault(input.project, checkout.environmentId);
        const unchanged = { value: defaultCheckoutOf(kept), changed: false };
        // A stale tab or a claim sent before the forget must not make it count again.
        if ((yield* forgottenRow(input.project, checkout)).length > 0) return unchanged;
        // A kept default gives way only when gone; the person's choice of none, only to a new one.
        if (
          kept !== undefined &&
          !(kept.project_id === null ? input.made === true : kept.project_id === input.replaces)
        )
          return unchanged;
        const row = {
          project_slug: input.project,
          environment_id: checkout.environmentId,
          project_id: checkout.projectId,
          workspace_root: checkout.workspaceRoot,
        };
        const written = yield* kept === undefined
          ? sql`
              INSERT INTO default_checkouts ${sql.insert(row)}
              ON CONFLICT (project_slug, environment_id) DO NOTHING
              RETURNING project_id
            `
          : sql`
              UPDATE default_checkouts
              SET project_id = ${row.project_id}, workspace_root = ${row.workspace_root}
              WHERE project_slug = ${row.project_slug}
                AND environment_id = ${row.environment_id}
                AND project_id IS ${kept.project_id}
              RETURNING project_id
            `;
        return {
          value: defaultCheckoutOf(yield* keptDefault(input.project, checkout.environmentId)),
          changed: written.length > 0,
        };
      }),
    );
  });

  const bringBack = (project: string, checkout: MoorageCheckoutRef) =>
    sql`
      DELETE FROM forgotten_checkouts
      WHERE project_slug = ${project}
        AND environment_id = ${checkout.environmentId}
        AND project_id = ${checkout.projectId}
      RETURNING project_id
    `;

  const chooseDefaultCheckout = Effect.fn("ProductStore.chooseDefaultCheckout")(
    (input: MoorageChooseDefaultCheckoutInput) =>
      committing(
        Effect.gen(function* () {
          yield* existing("project", input.project, yield* projectRow(input.project));
          const { checkout } = input;
          yield* bringBack(input.project, checkout);
          yield* sql`
            INSERT INTO default_checkouts ${sql.insert({
              project_slug: input.project,
              environment_id: checkout.environmentId,
              project_id: checkout.projectId,
              workspace_root: checkout.workspaceRoot,
            })}
            ON CONFLICT (project_slug, environment_id) DO UPDATE SET
              project_id = excluded.project_id,
              workspace_root = excluded.workspace_root
          `;
          return checkout;
        }),
      ),
  );

  const forgetCheckout = Effect.fn("ProductStore.forgetCheckout")((input: MoorageCheckoutInput) =>
    committingIf(
      Effect.gen(function* () {
        yield* existing("project", input.project, yield* projectRow(input.project));
        const { checkout } = input;
        const forgotten = yield* sql`
          INSERT INTO forgotten_checkouts ${sql.insert({
            project_slug: input.project,
            environment_id: checkout.environmentId,
            project_id: checkout.projectId,
          })}
          ON CONFLICT DO NOTHING
          RETURNING project_id
        `;
        // Forgetting the default is choosing none there, so no found checkout takes its place.
        const choseNone = yield* sql`
          UPDATE default_checkouts SET project_id = NULL, workspace_root = NULL
          WHERE project_slug = ${input.project}
            AND environment_id = ${checkout.environmentId}
            AND project_id = ${checkout.projectId}
          RETURNING environment_id
        `;
        return { value: undefined, changed: forgotten.length > 0 || choseNone.length > 0 };
      }),
    ),
  );

  const bringBackCheckout = Effect.fn("ProductStore.bringBackCheckout")(
    (input: MoorageCheckoutInput) =>
      committingIf(
        Effect.gen(function* () {
          yield* existing("project", input.project, yield* projectRow(input.project));
          const removed = yield* bringBack(input.project, input.checkout);
          return { value: undefined, changed: removed.length > 0 };
        }),
      ),
  );

  return ProductStore.of({
    list,
    projectOfRepository,
    mainServerId: sql<{ readonly main_server_id: string }>`
      SELECT main_server_id FROM products_state
    `.pipe(
      Effect.map(([row]) => row!.main_server_id),
      Effect.mapError(unavailable("read")),
    ),
    // What a removed Project had stays for its repository. The first step's time is in UTC.
    size: sql<{ readonly products: number; readonly more: number; readonly since: number }>`
      SELECT (SELECT COUNT(*) FROM products) AS products,
        (SELECT COUNT(*) FROM removed_slugs WHERE kind = 'project') AS more,
        (SELECT CAST(strftime('%s', MIN(created_at)) AS INTEGER) * 1000
          FROM moorage_products_migrations) AS since
    `.pipe(
      Effect.map(([row]) => row!),
      Effect.mapError(unavailable("read")),
    ),
    changes,
    addProduct,
    changeProduct,
    removeProduct,
    addProject,
    changeProject,
    removeProject,
    claimDefaultCheckout,
    chooseDefaultCheckout,
    forgetCheckout,
    bringBackCheckout,
  });
});

export const layer = Layer.effect(ProductStore, make);
