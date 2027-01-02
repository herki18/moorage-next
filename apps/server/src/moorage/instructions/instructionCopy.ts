import type { MoorageThreadInstructions } from "@t3tools/contracts/moorageInstructions";
import type { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import type { ProductInstructions } from "@t3tools/provider-core/server/moorageInstructions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { CopySource } from "../copies/CopySender.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import { makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import * as InstructionStore from "../products/InstructionStore.ts";
import * as ProductStore from "../products/ProductStore.ts";
import {
  decodeInstructionsCopy,
  encodeInstructionsCopy,
  INSTRUCTIONS_COPY,
} from "./instructionCopyFormat.ts";

/** What the server that keeps Products sends. None where their storage did not open. */
export const instructionCopySource = Effect.gen(function* () {
  const instructions = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  if (Option.isNone(instructions) || Option.isNone(products)) return [];
  return [
    {
      kind: INSTRUCTIONS_COPY,
      // A new name, a removed Project or another repository changes it as a new text does.
      changes: Stream.merge(instructions.value.changes, products.value.changes),
      body: instructions.value.allByRepository.pipe(
        Effect.map((all) => Object.fromEntries(all)),
        Effect.flatMap(encodeInstructionsCopy),
        Effect.map((body) => ({ body, blobs: [] })),
      ),
      blob: () => Effect.succeed(null),
    } satisfies CopySource,
  ];
});

export interface InstructionsByRepository {
  /** Of all these repositories at one moment. */
  readonly forRepositories: (
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<ProductInstructions>,
    MoorageProductsUnavailableError | ReceivedCopies.CopiesUnavailableError | Schema.SchemaError
  >;
  /** Whether there is anything to give from, and the copy it is when it is one. */
  readonly origin: Effect.Effect<Pick<MoorageThreadInstructions, "kept" | "unreadable" | "copy">>;
}

/**
 * Where this server's threads get instructions from now: its own Products, or the copy from the main
 * server. None when that storage did not open.
 */
export const instructionsByRepository = Effect.gen(function* () {
  const isMain = yield* makeIsMainServer;
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const copies = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
  const kept = Option.map(store, (service): InstructionsByRepository => ({
    forRepositories: (keys) =>
      Effect.map(Effect.forEach(keys, service.forRepository), (found) => found.flat()),
    origin: Effect.succeed({ kept: true }),
  }));
  const copied = Option.map(copies, (held): InstructionsByRepository => ({
    forRepositories: Effect.fnUntraced(function* (keys) {
      const copy = yield* held.read(INSTRUCTIONS_COPY);
      if (copy === null) return [];
      const all = yield* decodeInstructionsCopy(copy.body);
      return keys.flatMap((key) => all[key] ?? []);
    }),
    origin: held.read(INSTRUCTIONS_COPY).pipe(
      Effect.map((copy) =>
        copy === null
          ? { kept: false }
          : { kept: true, copy: { from: copy.from, confirmedAt: copy.confirmedAt } },
      ),
      Effect.orElseSucceed(() => ({ kept: false, unreadable: true })),
    ),
  }));
  return Effect.map(isMain, (here) => (here ? kept : copied));
});
