import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageThreadInstructions } from "@t3tools/contracts/moorageInstructions";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  buildProductInstructions,
  ProductInstructions,
} from "@t3tools/provider-core/server/moorageInstructions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { checkoutKey } from "../products/repository.ts";
import { instructionsByRepository } from "./instructionCopy.ts";

export interface ThreadPlace {
  readonly threadId: ThreadId;
  /** The thread it was forked from, whose conversation it starts with. */
  readonly forkedFrom?: ThreadId | undefined;
  readonly folders: ReadonlyArray<string>;
}

/** Finds what a thread is told about its Product and Projects, and remembers what it was told. */
export class ThreadInstructions extends Context.Service<
  ThreadInstructions,
  {
    /**
     * For the thread's next turn: the Products' first, then the Projects', then how work on those is
     * delivered. An owner whose text ended since the thread got it is in it with version 0, as the
     * conversation still holds the old text. Never fails a turn: when something can't be read, the
     * thread keeps what it had.
     */
    readonly forTurn: (input: ThreadPlace) => Effect.Effect<ReadonlyArray<ProductInstructions>>;
    /**
     * What people wrote that the thread's last turn worked with, and what its next one gets where
     * that differs.
     */
    readonly ofThread: (
      input: ThreadPlace,
    ) => Effect.Effect<MoorageThreadInstructions, SqlError.SqlError | Schema.SchemaError>;
    /** Remembers what a turn that starts was given. */
    readonly received: (
      threadId: ThreadId,
      instructions: ReadonlyArray<ProductInstructions>,
    ) => Effect.Effect<void>;
    /** The repositories these folders are checkouts of, as Projects name them. */
    readonly repositoriesOf: (
      folders: ReadonlyArray<string>,
    ) => Effect.Effect<
      ReadonlyArray<string>,
      RepositoryIdentityResolver.RepositoryIdentityUnavailableError
    >;
    /** Each time a thread was told something new. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/moorage/instructions/ThreadInstructions") {}

/** The thread whose conversation this one starts with, for a fork. */
export const forkedFrom = ({
  lineage,
}: Pick<OrchestrationV2AppThread, "lineage">): ThreadId | undefined =>
  lineage.relationshipToParent === "fork" ? (lineage.parentThreadId ?? undefined) : undefined;

const ReceivedJson = Schema.fromJsonString(Schema.Array(ProductInstructions));
const encodeReceived = Schema.encodeSync(ReceivedJson);
const decodeReceived = Schema.decodeEffect(ReceivedJson);

const ownerKey = ({ kind, slug }: Pick<ProductInstructions, "kind" | "slug">) => `${kind}:${slug}`;

const ORDER = ["product", "project", "delivery"];

/** Each owner once, the Products before the Projects. */
export const ownersInOrder = <Instructions extends ProductInstructions>(
  found: ReadonlyArray<Instructions>,
): ReadonlyArray<Instructions> =>
  [...new Map(found.map((entry) => [ownerKey(entry), entry])).values()].toSorted(
    (left, right) => ORDER.indexOf(left.kind) - ORDER.indexOf(right.kind),
  );

/** The ones people wrote. Settings > Products shows the rest as fields of the Project. */
const written = (instructions: ReadonlyArray<ProductInstructions>) =>
  instructions.flatMap(({ kind, ...entry }) => (kind === "delivery" ? [] : [{ ...entry, kind }]));

const make = Effect.gen(function* () {
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  // Each is missing where its storage is not kept or did not open; threads go on without it.
  const storeNow = yield* instructionsByRepository;
  const database = yield* Effect.serviceOption(MoorageDatabase.MoorageDatabase);
  const changed = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);

  const latest = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (Option.isNone(database)) return undefined;
    const { sql } = database.value;
    const [row] = yield* sql<{
      readonly sequence: number;
      readonly received_json: string;
      readonly at: number;
    }>`
      SELECT sequence, received_json, at FROM thread_instructions
      WHERE thread_id = ${threadId} ORDER BY sequence DESC LIMIT 1
    `;
    return row;
  });

  /** What the thread's conversation holds: its own, or what a new fork starts with. */
  const held = Effect.fnUntraced(function* (threadId: ThreadId, forkedFrom: ThreadId | undefined) {
    const own = yield* latest(threadId);
    const row = own ?? (forkedFrom === undefined ? undefined : yield* latest(forkedFrom));
    return {
      received: row === undefined ? [] : yield* decodeReceived(row.received_json),
      at: row?.at ?? null,
      forked: own === undefined && row !== undefined,
    };
  });

  const repositoriesOf = Effect.fn("ThreadInstructions.repositoriesOf")(function* (
    folders: ReadonlyArray<string>,
  ) {
    const keys = yield* Effect.forEach([...new Set(folders)], (folder) =>
      Effect.map(identities.resolve(folder), (identity) =>
        identity === null ? [] : [checkoutKey(identity)],
      ),
    );
    return [...new Set(keys.flat())];
  });

  const forTurn: ThreadInstructions["Service"]["forTurn"] = Effect.fn("ThreadInstructions.forTurn")(
    function* ({ threadId, forkedFrom, folders }) {
      const before = yield* held(threadId, forkedFrom).pipe(
        Effect.map(({ received }) => received),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the instructions a thread has.", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
      const store = yield* storeNow;
      if (Option.isNone(store)) return before;
      return yield* repositoriesOf(folders).pipe(
        Effect.flatMap(store.value.forRepositories),
        Effect.map((found) => {
          const now = ownersInOrder(found);
          const owners = new Set(now.map(ownerKey));
          const ended = before.filter((entry) => !owners.has(ownerKey(entry)));
          return [...now, ...ended.map((entry) => ({ ...entry, version: 0, text: "" }))];
        }),
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the instructions for a thread.", { cause }).pipe(
            Effect.as(before),
          ),
        ),
      );
    },
  );

  return ThreadInstructions.of({
    forTurn,
    ofThread: Effect.fn("ThreadInstructions.ofThread")(function* (place) {
      const before = yield* held(place.threadId, place.forkedFrom);
      const received = written(before.received);
      const next = written(yield* forTurn(place));
      const store = yield* storeNow;
      return {
        ...(Option.isSome(store) ? yield* store.value.origin : { kept: false, unreadable: true }),
        ...before,
        received,
        next: buildProductInstructions(next) === buildProductInstructions(received) ? null : next,
      };
    }),
    repositoriesOf,
    changes: Stream.fromPubSub(changed),
    received: Effect.fn("ThreadInstructions.received")(
      function* (threadId, instructions) {
        if (Option.isNone(database)) return;
        const { sql } = database.value;
        const json = encodeReceived(instructions);
        const at = yield* Clock.currentTimeMillis;
        const news = yield* sql.withTransaction(
          Effect.gen(function* () {
            const row = yield* latest(threadId);
            if ((row?.received_json ?? "[]") === json) return false;
            yield* sql`
              INSERT INTO thread_instructions ${sql.insert({
                thread_id: threadId,
                sequence: (row?.sequence ?? 0) + 1,
                received_json: json,
                at,
              })}
            `;
            return true;
          }),
        );
        if (news) yield* PubSub.publish(changed, undefined);
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not record the instructions a thread got.", { cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(ThreadInstructions, make);
