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
import * as Schema from "effect/Schema";

import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { checkoutKey } from "../products/repository.ts";
import { type InstructionsByRepository, instructionsByRepository } from "./instructionCopy.ts";

interface ThreadPlace {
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
     * For the thread's next turn: the Products' first, then the Projects'. An owner whose text
     * ended since the thread got it is in it with version 0, as the conversation still holds the
     * old text. Never fails a turn: when something can't be read, the thread keeps what it had.
     */
    readonly forTurn: (input: ThreadPlace) => Effect.Effect<ReadonlyArray<ProductInstructions>>;
    /** What the thread's last turn worked with, and what its next one gets where that differs. */
    readonly ofThread: (input: ThreadPlace) => Effect.Effect<MoorageThreadInstructions>;
    /** Remembers what a turn that starts was given. */
    readonly received: (
      threadId: ThreadId,
      instructions: ReadonlyArray<ProductInstructions>,
    ) => Effect.Effect<void>;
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

const make = Effect.gen(function* () {
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  // Each is missing where its storage is not kept or did not open; threads go on without it.
  const store = yield* instructionsByRepository;
  const database = yield* Effect.serviceOption(MoorageDatabase.MoorageDatabase);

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
    const row =
      (yield* latest(threadId)) ??
      (forkedFrom === undefined ? undefined : yield* latest(forkedFrom));
    return row === undefined ? [] : yield* decodeReceived(row.received_json);
  });

  const current = Effect.fnUntraced(function* (
    from: InstructionsByRepository,
    folders: ReadonlyArray<string>,
  ) {
    const keys = yield* Effect.forEach([...new Set(folders)], (folder) =>
      Effect.map(identities.resolve(folder), (identity) =>
        identity === null ? [] : [checkoutKey(identity)],
      ),
    );
    const found = yield* Effect.forEach([...new Set(keys.flat())], from.forRepository);
    const each = new Map(found.flat().map((entry) => [ownerKey(entry), entry]));
    return [...each.values()].toSorted(
      (left, right) => Number(left.kind === "project") - Number(right.kind === "project"),
    );
  });

  const forTurn: ThreadInstructions["Service"]["forTurn"] = Effect.fn("ThreadInstructions.forTurn")(
    function* ({ threadId, forkedFrom, folders }) {
      const before = yield* held(threadId, forkedFrom).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the instructions a thread has.", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
      if (Option.isNone(store)) return before;
      return yield* current(store.value, folders).pipe(
        Effect.map((now) => {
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
      const row = yield* latest(place.threadId).pipe(Effect.orElseSucceed(() => undefined));
      const received =
        row === undefined
          ? []
          : yield* decodeReceived(row.received_json).pipe(Effect.orElseSucceed(() => []));
      const next = yield* forTurn(place);
      return {
        ...(Option.isSome(store) ? yield* store.value.origin : { kept: false }),
        received,
        at: row?.at ?? null,
        next: buildProductInstructions(next) === buildProductInstructions(received) ? null : next,
      };
    }),
    received: Effect.fn("ThreadInstructions.received")(
      function* (threadId, instructions) {
        if (Option.isNone(database)) return;
        const { sql } = database.value;
        const json = encodeReceived(instructions);
        const at = yield* Clock.currentTimeMillis;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const row = yield* latest(threadId);
            if ((row?.received_json ?? "[]") === json) return;
            yield* sql`
              INSERT INTO thread_instructions ${sql.insert({
                thread_id: threadId,
                sequence: (row?.sequence ?? 0) + 1,
                received_json: json,
                at,
              })}
            `;
          }),
        );
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not record the instructions a thread got.", { cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(ThreadInstructions, make);
