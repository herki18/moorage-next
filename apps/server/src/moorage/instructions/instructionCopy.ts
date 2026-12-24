import type { MoorageThreadInstructions } from "@t3tools/contracts/moorageInstructions";
import type { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import { ProductInstructions } from "@t3tools/provider-core/server/moorageInstructions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { CopySource } from "../copies/CopySender.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import * as InstructionStore from "../products/InstructionStore.ts";
import * as ProductStore from "../products/ProductStore.ts";

const KIND = "instructions";

/** By repository key: what a thread in it gets. A repository that is not in it gets nothing. */
const CopyJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(ProductInstructions)),
);
const encodeCopy = Schema.encodeEffect(CopyJson);
const decodeCopy = Schema.decodeEffect(CopyJson);

/** What the server that keeps Products sends. None where their storage did not open. */
export const instructionCopySource = Effect.gen(function* () {
  const instructions = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  if (Option.isNone(instructions) || Option.isNone(products)) return [];
  return [
    {
      kind: KIND,
      // A new name, a removed Project or another repository changes it as a new text does.
      changes: Stream.merge(instructions.value.changes, products.value.changes),
      body: instructions.value.allByRepository.pipe(
        Effect.map((all) => Object.fromEntries(all)),
        Effect.flatMap(encodeCopy),
        Effect.map((body) => ({ body, blobs: new Map() })),
      ),
    } satisfies CopySource,
  ];
});

export interface InstructionsByRepository {
  readonly forRepository: (
    key: string,
  ) => Effect.Effect<
    ReadonlyArray<ProductInstructions>,
    MoorageProductsUnavailableError | ReceivedCopies.CopiesUnavailableError | Schema.SchemaError
  >;
  /** Whether there is anything to give from, and the copy it is when it is one. */
  readonly origin: Effect.Effect<Pick<MoorageThreadInstructions, "kept" | "copy">>;
}

/**
 * Where this server's threads get instructions from: its own Products, or the copy from the server
 * that keeps them. None when that storage did not open.
 */
export const instructionsByRepository = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  if (Option.isSome(store))
    return Option.some<InstructionsByRepository>({
      forRepository: store.value.forRepository,
      origin: Effect.succeed({ kept: true }),
    });
  const copies = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
  return Option.map(copies, (held): InstructionsByRepository => ({
    forRepository: Effect.fnUntraced(function* (key) {
      const copy = yield* held.read(KIND);
      return copy === null ? [] : ((yield* decodeCopy(copy.body))[key] ?? []);
    }),
    origin: held.read(KIND).pipe(
      Effect.map((copy) =>
        copy === null
          ? { kept: false }
          : { kept: true, copy: { from: copy.from, confirmedAt: copy.confirmedAt } },
      ),
      // Unreadable is not "no copy".
      Effect.orElseSucceed(() => ({ kept: true })),
    ),
  }));
});
