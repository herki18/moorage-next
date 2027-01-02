import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageInstructions,
  MOORAGE_INSTRUCTIONS_MAX_BYTES,
  type MoorageInstructionsDecideInput,
  MoorageInstructionsChangedError,
  MoorageInstructionsNotFoundError,
  type MoorageInstructionsOwner,
  type MoorageInstructionsSaveInput,
  type MoorageInstructionsSuggestion,
  MoorageInstructionsSuggestionGoneError,
  MoorageInstructionsTooLongError,
  type MoorageInstructionsVersionInput,
  type MoorageInstructionsVersionText,
  type MoorageInstructionsWaiting,
  moorageInstructionsBytes,
  moorageInstructionsText,
} from "@t3tools/contracts/moorageInstructions";
import {
  MOORAGE_CHECKS_MAX_LENGTH,
  MoorageProductsUnavailableError,
} from "@t3tools/contracts/moorageProducts";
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

import { onListsReplaced } from "../backups/listsReplaced.ts";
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
    /**
     * Keeps an agent's new text until a person decides on it, instead of an earlier one of its
     * thread. Refused when they changed since the agent read them. Null when they say this already.
     */
    readonly suggest: (
      input: {
        readonly owner: MoorageInstructionsOwner;
        readonly text: string;
        readonly reason: string;
        readonly base: number;
        readonly threadId: ThreadId;
      },
      by: MoorageWorkActor,
    ) => Effect.Effect<
      MoorageInstructionsSuggestion | null,
      ReadError | MoorageInstructionsChangedError | MoorageInstructionsTooLongError
    >;
    /** A person's yes or no. A yes makes the text the newest version, in the agent's name. */
    readonly decide: (
      input: MoorageInstructionsDecideInput,
    ) => Effect.Effect<
      MoorageInstructions,
      ReadError | MoorageInstructionsChangedError | MoorageInstructionsSuggestionGoneError
    >;
    readonly waiting: Effect.Effect<MoorageInstructionsWaiting, MoorageProductsUnavailableError>;
    /** One event on subscribing, then one after each change. */
    readonly changes: Stream.Stream<void>;
    /**
     * What a thread in this repository gets: its Product's first, then its Project's, then how the
     * Project's work is delivered. Empty when no Project has the repository. `key` is spelled as
     * `repositoryKey` does.
     */
    readonly forRepository: (
      key: string,
    ) => Effect.Effect<ReadonlyArray<ProductInstructions>, MoorageProductsUnavailableError>;
    /**
     * `forRepository` of every Project, by the repository's key.
     * A suggestion is in it only once a person approved it.
     */
    readonly allByRepository: Effect.Effect<
      ReadonlyArray<readonly [key: string, instructions: ReadonlyArray<ProductInstructions>]>,
      MoorageProductsUnavailableError
    >;
    /**
     * What people wrote or can write for it: also those that have no text, which is version 0 or a
     * later, empty one.
     */
    readonly ownersOf: (
      key: string,
    ) => Effect.Effect<
      ReadonlyArray<ProductInstructions & Pick<MoorageInstructionsOwner, "kind">>,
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
  readonly branch: string;
  readonly checks: string;
  readonly product_slug: string;
  readonly product_name: string;
}

interface SuggestionRow {
  readonly id: number;
  readonly owner_kind: "product" | "project";
  readonly owner_slug: string;
  readonly base: number;
  readonly text: string;
  readonly reason: string;
  readonly by_json: string;
  readonly at: number;
  readonly replaces: number;
}

const ActorJson = Schema.fromJsonString(MoorageWorkActor);
const encodeActor = Schema.encodeSync(ActorJson);
const decodeActor = Schema.decodeSync(ActorJson);

const suggestionOf = (row: SuggestionRow): MoorageInstructionsSuggestion => ({
  id: row.id,
  base: row.base,
  text: row.text,
  reason: row.reason,
  by: decodeActor(row.by_json),
  at: row.at,
  replaces: row.replaces === 1,
});

const checksText = (checks: string) =>
  checks.length > MOORAGE_CHECKS_MAX_LENGTH
    ? // Saved before there was a limit. Codex would cut it, and what to do with it too.
      'This project\'s checks are too long to give to agents. Put this line in the pull request: "Checks: not run, they are too long and need a script (Settings > Products)".'
    : `Before you open one, commit your work and run this project's checks at the top of your folder, in bash: \`${checks}\`. Fix what your changes broke. Put one line in the pull request: "Checks: passed", "Checks: failed" and what failed, or, if the command could not start, "Checks: not run" and why. Open it in each case. After later changes, run them again before you push, and update the line.`;

/** How a Project's work is delivered, as its agents are told. */
const deliveryText = ({ branch, checks }: Pick<ProjectRow, "branch" | "checks">) =>
  [`Pull requests go into \`${branch}\`.`, ...(checks === "" ? [] : [checksText(checks)])].join(
    "\n\n",
  );

const unavailable = (operation: "read" | "write") => (cause: SqlError.SqlError) =>
  new MoorageProductsUnavailableError({ operation, cause });

const make = Effect.gen(function* () {
  const { sql } = yield* ProductsDatabase.ProductsDatabase;
  // Sliding: an app that reads slowly needs only to know that something changed.
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
  yield* onListsReplaced(Effect.asVoid(PubSub.publish(changed, undefined)));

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
    const suggestions = yield* sql<SuggestionRow>`
      SELECT * FROM instruction_suggestions
      WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug}
      ORDER BY id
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
      suggestions: suggestions.map(suggestionOf),
    } satisfies MoorageInstructions;
  });

  const reading = <A, E>(body: Effect.Effect<A, E | SqlError.SqlError>) =>
    sql
      .withTransaction(body)
      .pipe(
        Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("read")(cause))),
      );

  const projects = sql`
    SELECT p.slug, p.name, p.repository, p.repository_key, p.branch, p.checks,
      d.slug AS product_slug, d.name AS product_name
    FROM projects p JOIN products d ON d.slug = p.product_slug
  `;

  /** The Project's Product, then the Project, also without a text. */
  const ownersIn = Effect.fnUntraced(function* (project: ProjectRow) {
    const owners = [
      { kind: "product", slug: project.product_slug, name: project.product_name },
      {
        kind: "project",
        slug: project.slug,
        name: project.name,
        repository: project.repository,
      },
    ] as const;
    return yield* Effect.forEach(owners, (owner) =>
      Effect.map(newest(owner), (row) => ({ ...owner, ...(row ?? { version: 0, text: "" }) })),
    );
  });
  /** What the Project's threads get: what people wrote, and how its work is delivered. */
  const givenIn = (project: ProjectRow) =>
    Effect.map(ownersIn(project), (owners): ReadonlyArray<ProductInstructions> => [
      ...owners.filter(({ text }) => text !== ""),
      {
        kind: "delivery",
        slug: project.slug,
        name: project.name,
        repository: project.repository,
        version: 1,
        text: deliveryText(project),
      },
    ]);

  /** Commits, then tells the apps unless the body changed nothing. */
  const committing = <A, E>(
    body: Effect.Effect<{ readonly value: A; readonly news: boolean }, E | SqlError.SqlError>,
  ) =>
    sql.withTransaction(body).pipe(
      Effect.tap(({ news }) => (news ? PubSub.publish(changed, undefined) : Effect.void)),
      Effect.map(({ value }) => value),
      Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(unavailable("write")(cause))),
      Effect.uninterruptible,
    );

  const checkedText = Effect.fnUntraced(function* (written: string) {
    const text = moorageInstructionsText(written);
    const bytes = moorageInstructionsBytes(text);
    return bytes > MOORAGE_INSTRUCTIONS_MAX_BYTES
      ? yield* new MoorageInstructionsTooLongError({ bytes })
      : text;
  });

  /** The newest version, once it is known to be the one a change was made from. */
  const newestAt = Effect.fnUntraced(function* (owner: MoorageInstructionsOwner, version: number) {
    yield* requireOwner(owner);
    const current = (yield* newest(owner)) ?? { version: 0, text: "" };
    if (current.version !== version)
      return yield* new MoorageInstructionsChangedError({ owner, version: current.version });
    return current;
  });

  const add = (
    owner: MoorageInstructionsOwner,
    entry: { readonly version: number; readonly text: string; readonly by: MoorageWorkActor },
  ) =>
    Effect.flatMap(
      Clock.currentTimeMillis,
      (at) => sql`
        INSERT INTO instructions ${sql.insert({
          owner_kind: owner.kind,
          owner_slug: owner.slug,
          version: entry.version,
          text: entry.text,
          by_json: encodeActor(entry.by),
          at,
        })}
      `,
    );

  const save = Effect.fn("InstructionStore.save")(function* (
    { owner, text: written, expectedVersion }: MoorageInstructionsSaveInput,
    by: MoorageWorkActor,
  ) {
    const text = yield* checkedText(written);
    return yield* committing(
      Effect.gen(function* () {
        const current = yield* newestAt(owner, expectedVersion);
        const news = current.text !== text;
        if (news) yield* add(owner, { version: current.version + 1, text, by });
        return { value: yield* read(owner), news };
      }),
    );
  });

  const suggest: InstructionStore["Service"]["suggest"] = Effect.fn("InstructionStore.suggest")(
    function* ({ owner, text: written, reason, base, threadId }, by) {
      const text = yield* checkedText(written);
      const at = yield* Clock.currentTimeMillis;
      return yield* committing(
        Effect.gen(function* () {
          const current = yield* newestAt(owner, base);
          if (current.text === text) return { value: null, news: false };
          const replaced = yield* sql`
            DELETE FROM instruction_suggestions
            WHERE owner_kind = ${owner.kind} AND owner_slug = ${owner.slug}
              AND thread_id = ${threadId}
            RETURNING id
          `;
          const [row] = yield* sql<SuggestionRow>`
            INSERT INTO instruction_suggestions ${sql.insert({
              owner_kind: owner.kind,
              owner_slug: owner.slug,
              base,
              text,
              reason,
              by_json: encodeActor(by),
              thread_id: threadId,
              at,
              replaces: replaced.length > 0 ? 1 : 0,
            })} RETURNING *
          `;
          return { value: suggestionOf(row!), news: true };
        }),
      );
    },
  );

  const decide = Effect.fn("InstructionStore.decide")(function* ({
    suggestion,
    decision,
    expectedVersion,
  }: MoorageInstructionsDecideInput) {
    return yield* committing(
      Effect.gen(function* () {
        const [row] = yield* sql<SuggestionRow>`
          DELETE FROM instruction_suggestions WHERE id = ${suggestion} RETURNING *
        `;
        if (row === undefined)
          return yield* new MoorageInstructionsSuggestionGoneError({ suggestion });
        const owner = { kind: row.owner_kind, slug: row.owner_slug };
        if (decision === "approve") {
          const current = yield* newestAt(owner, expectedVersion);
          const { text, by } = suggestionOf(row);
          if (current.text !== text) yield* add(owner, { version: current.version + 1, text, by });
        }
        return { value: yield* read(owner), news: true };
      }),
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
      Effect.map(PubSub.subscribe(changed), (subscription) =>
        Stream.concat(Stream.make(undefined), Stream.fromSubscription(subscription)),
      ),
    ),
    forRepository: Effect.fn("InstructionStore.forRepository")((key) =>
      reading(
        Effect.gen(function* () {
          const [project] = yield* sql<ProjectRow>`${projects} WHERE p.repository_key = ${key}`;
          return project === undefined ? [] : yield* givenIn(project);
        }),
      ),
    ),
    ownersOf: Effect.fn("InstructionStore.ownersOf")((key) =>
      reading(
        Effect.gen(function* () {
          const [project] = yield* sql<ProjectRow>`${projects} WHERE p.repository_key = ${key}`;
          return project === undefined ? [] : yield* ownersIn(project);
        }),
      ),
    ),
    allByRepository: reading(
      Effect.gen(function* () {
        const rows = yield* sql<ProjectRow>`${projects} ORDER BY p.repository_key`;
        return yield* Effect.forEach(rows, (project) =>
          Effect.map(givenIn(project), (given) => [project.repository_key, given] as const),
        );
      }),
    ).pipe(Effect.withSpan("InstructionStore.allByRepository")),
    suggest,
    decide,
    waiting: reading(
      Effect.map(
        sql<Pick<SuggestionRow, "id" | "owner_kind" | "owner_slug" | "by_json">>`
          SELECT id, owner_kind, owner_slug, by_json FROM instruction_suggestions ORDER BY id
        `,
        (rows) => ({
          owners: [
            ...Map.groupBy(rows, (row) => `${row.owner_kind}:${row.owner_slug}`).values(),
          ].map((waiting) => ({
            kind: waiting[0]!.owner_kind,
            slug: waiting[0]!.owner_slug,
            count: waiting.length,
            suggestions: waiting.map(({ id, by_json }) => {
              const { thread } = decodeActor(by_json);
              return thread === undefined ? { id } : { id, thread };
            }),
          })),
        }),
      ),
    ).pipe(Effect.withSpan("InstructionStore.waiting")),
  });
});

export const layer = Layer.effect(InstructionStore, make);
