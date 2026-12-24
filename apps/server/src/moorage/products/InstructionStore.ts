import {
  type MoorageInstructions,
  MOORAGE_INSTRUCTIONS_MAX_BYTES,
  type MoorageInstructionsChange,
  MoorageInstructionsChangedError,
  MoorageInstructionsNotFoundError,
  type MoorageInstructionsOwner,
  type MoorageInstructionsSaveInput,
  MoorageInstructionsTooLongError,
  type MoorageInstructionsVersionInput,
  type MoorageInstructionsVersionText,
  moorageInstructionsBytes,
  moorageInstructionsText,
} from "@t3tools/contracts/moorageInstructions";
import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import type { ProductInstructions } from "@t3tools/provider-core/server/moorageInstructions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ProductsDatabase from "./ProductsDatabase.ts";

type ReadError = MoorageInstructionsNotFoundError | MoorageProductsUnavailableError;

/** What people wrote for agents on each Product and Project, with every version of it. */
export class InstructionStore extends Context.Service<
  InstructionStore,
  {
    readonly get: (
      owner: MoorageInstructionsOwner,
    ) => Effect.Effect<MoorageInstructions, ReadError>;
    readonly version: (
      input: MoorageInstructionsVersionInput,
    ) => Effect.Effect<MoorageInstructionsVersionText, ReadError>;
    readonly save: (
      input: MoorageInstructionsSaveInput,
      by: MoorageWorkActor,
    ) => Effect.Effect<
      MoorageInstructions,
      ReadError | MoorageInstructionsChangedError | MoorageInstructionsTooLongError
    >;
    /** The state on subscribing, then one event after each change. */
    readonly changes: Stream.Stream<MoorageInstructionsChange, MoorageProductsUnavailableError>;
    /**
     * What a thread in this repository gets: its Product's first, then its Project's. Empty when no
     * Project has the repository or nothing is written. `key` is spelled as `repositoryKey` does.
     */
    readonly forRepository: (
      key: string,
    ) => Effect.Effect<ReadonlyArray<ProductInstructions>, MoorageProductsUnavailableError>;
    /** `forRepository` of every Project that gives its threads something, by the repository's key. */
    readonly allByRepository: Effect.Effect<
      ReadonlyArray<readonly [key: string, instructions: ReadonlyArray<ProductInstructions>]>,
      MoorageProductsUnavailableError
    >;
  }
>()("t3/moorage/products/InstructionStore") {}

interface VersionRow {
  readonly version: number;
  readonly text: string;
  readonly by_json: string;
  readonly at: number;
}

interface ProjectRow {
  readonly slug: string;
  readonly name: string;
  readonly repository: string;
  readonly repository_key: string;
  readonly product_slug: string;
  readonly product_name: string;
}

const ActorJson = Schema.fromJsonString(MoorageWorkActor);
const encodeActor = Schema.encodeSync(ActorJson);
const decodeActor = Schema.decodeSync(ActorJson);

const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
  new MoorageProductsUnavailableError({ operation, cause });

const make = Effect.gen(function* () {
  const { sql } = yield* ProductsDatabase.ProductsDatabase;
  // Sliding: an app that reads slowly needs only the newest state.
  const changed = yield* Effect.acquireRelease(
    PubSub.sliding<MoorageInstructionsChange>(1),
    PubSub.shutdown,
  );

  const requireOwner = Effect.fnUntraced(function* (owner: MoorageInstructionsOwner) {
    const [row] = yield* sql<{ readonly slug: string }>`
      SELECT slug FROM ${sql(owner.kind === "product" ? "products" : "projects")}
      WHERE slug = ${owner.slug}
    `;
    if (row === undefined) return yield* new MoorageInstructionsNotFoundError({ owner });
  });

  const newest = (owner: MoorageInstructionsOwner) =>
    sql<{ readonly version: number; readonly text: string }>`
      SELECT version, text FROM instructions
      WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug}
      ORDER BY version DESC LIMIT 1
    `.pipe(Effect.map(([row]) => row));

  const read = Effect.fnUntraced(function* (owner: MoorageInstructionsOwner) {
    yield* requireOwner(owner);
    const rows = yield* sql<VersionRow>`
      SELECT version, text, by_json, at FROM instructions
      WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug}
      ORDER BY version DESC
    `;
    return {
      owner,
      text: rows[0]?.text ?? "",
      version: rows[0]?.version ?? 0,
      versions: rows.map((row) => ({
        version: row.version,
        by: decodeActor(row.by_json),
        at: row.at,
        empty: row.text === "",
      })),
    } satisfies MoorageInstructions;
  });

  const reading = <A, E>(body: Effect.Effect<A, E | SqlError.SqlError>) =>
    sql
      .withTransaction(body)
      .pipe(
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("read")(cause))),
      );

  const projects = sql`
    SELECT p.slug, p.name, p.repository, p.repository_key,
      d.slug AS product_slug, d.name AS product_name
    FROM projects p JOIN products d ON d.slug = p.product_slug
  `;

  const givenIn = Effect.fnUntraced(function* (project: ProjectRow) {
    const owners = [
      { kind: "product", slug: project.product_slug, name: project.product_name },
      {
        kind: "project",
        slug: project.slug,
        name: project.name,
        repository: project.repository,
      },
    ] as const;
    const found = yield* Effect.forEach(owners, (owner) =>
      Effect.map(newest(owner), (row) =>
        row === undefined || row.text === "" ? [] : [{ ...owner, ...row }],
      ),
    );
    return found.flat();
  });

  const revision = sql<{ readonly revision: number }>`
    SELECT revision FROM instructions_state
  `.pipe(Effect.map(([row]) => row!.revision));

  const save = Effect.fn("InstructionStore.save")(function* (
    input: MoorageInstructionsSaveInput,
    by: MoorageWorkActor,
  ) {
    const { owner } = input;
    const text = moorageInstructionsText(input.text);
    const bytes = moorageInstructionsBytes(text);
    if (bytes > MOORAGE_INSTRUCTIONS_MAX_BYTES)
      return yield* new MoorageInstructionsTooLongError({ bytes });
    const at = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireOwner(owner);
          const current = (yield* newest(owner)) ?? { version: 0, text: "" };
          if (current.version !== input.expectedVersion)
            return yield* new MoorageInstructionsChangedError({ owner, version: current.version });
          if (current.text === text) return { saved: yield* read(owner), change: null };
          yield* sql`
            INSERT INTO instructions ${sql.insert({
              owner_kind: owner.kind,
              owner_slug: owner.slug,
              version: current.version + 1,
              text,
              by_json: encodeActor(by),
              at,
            })}
          `;
          const [change] = yield* sql<{ readonly revision: number }>`
            UPDATE instructions_state SET revision = revision + 1 RETURNING revision
          `;
          return { saved: yield* read(owner), change: { revision: change!.revision } };
        }),
      )
      .pipe(
        Effect.tap(({ change }) =>
          change === null ? Effect.void : PubSub.publish(changed, change),
        ),
        Effect.map(({ saved }) => saved),
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("write")(cause))),
        Effect.uninterruptible,
      );
  });

  return InstructionStore.of({
    get: Effect.fn("InstructionStore.get")((owner) => reading(read(owner))),
    version: Effect.fn("InstructionStore.version")(({ owner, version }) =>
      reading(
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly text: string }>`
            SELECT text FROM instructions
            WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug}
              AND version = ${version}
          `;
          return row ?? (yield* new MoorageInstructionsNotFoundError({ owner, version }));
        }),
      ),
    ),
    save,
    changes: Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the read, so a change in between is not missed.
        const subscription = yield* PubSub.subscribe(changed);
        const now = yield* revision;
        return Stream.concat(Stream.make({ revision: now }), Stream.fromSubscription(subscription));
      }).pipe(Effect.mapError(unavailable("read"))),
    ),
    forRepository: Effect.fn("InstructionStore.forRepository")((key) =>
      reading(
        Effect.gen(function* () {
          const [project] = yield* sql<ProjectRow>`${projects} WHERE p.repository_key = ${key}`;
          return project === undefined ? [] : yield* givenIn(project);
        }),
      ),
    ),
    allByRepository: reading(
      Effect.gen(function* () {
        const rows = yield* sql<ProjectRow>`${projects} ORDER BY p.repository_key`;
        const all = yield* Effect.forEach(rows, (project) =>
          Effect.map(givenIn(project), (given) => [project.repository_key, given] as const),
        );
        return all.filter(([, given]) => given.length > 0);
      }),
    ).pipe(Effect.withSpan("InstructionStore.allByRepository")),
  });
});

export const layer = Layer.effect(InstructionStore, make);
