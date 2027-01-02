import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { served } from "../../mainServer/Served.ts";
import * as InstructionStore from "../../products/InstructionStore.ts";
import { ownersInOrder } from "../ThreadInstructions.ts";
import {
  InstructionsNotOfThreadError,
  InstructionsOutdatedError,
  InstructionsToolkit,
} from "./tools.ts";

const { instructions_read: readTool, instructions_suggest: suggestTool } =
  InstructionsToolkit.tools;
/** The repositories of the agent's thread, which its own server finds by the thread's folders. */
const OfThread = { repositories: Schema.Array(Schema.String) };

/** The instruction tools as the main server answers them. */
export const instructionsServed = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);

  /** The store, and what the thread's Product and Projects say now. */
  const here = Effect.fnUntraced(function* (repositories: ReadonlyArray<string>) {
    if (Option.isNone(store))
      return yield* new MoorageProductsUnavailableError({ operation: "open" });
    const found = yield* Effect.forEach(repositories, store.value.ownersOf);
    return { owners: ownersInOrder(found.flat()), store: store.value };
  });

  return {
    read: served({
      name: "instructions_read",
      input: Schema.Struct(OfThread),
      success: readTool.successSchema,
      failure: readTool.failureSchema,
      writes: false,
      run: Effect.fnUntraced(function* ({ repositories }) {
        const { owners } = yield* here(repositories);
        return {
          instructions: owners.map(({ kind, slug, name, version, text }) => ({
            kind,
            slug,
            name,
            version,
            text,
          })),
          ...(owners.length > 0
            ? {}
            : {
                note: "This thread's repository is no Project in Moorage Next, so it has no instructions and none can be suggested. Tell the person; they can add it in Settings > Products.",
              }),
        };
      }),
    }),
    suggest: served({
      name: "instructions_suggest",
      input: Schema.Struct({ ...suggestTool.parametersSchema.fields, ...OfThread }),
      success: suggestTool.successSchema,
      failure: suggestTool.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* ({ repositories, kind, slug, version, text, reason }, from) {
        const { owners, store: kept } = yield* here(repositories);
        const owner = owners.find((entry) => entry.kind === kind && entry.slug === slug);
        if (owner === undefined) return yield* new InstructionsNotOfThreadError({ slug });
        const suggestion = yield* kept
          .suggest(
            {
              owner: { kind, slug },
              text,
              reason,
              base: version,
              threadId: from.thread.threadId,
            },
            from,
          )
          .pipe(
            Effect.catchTags({
              MoorageInstructionsChangedError: ({ version: newest }) =>
                Effect.fail(new InstructionsOutdatedError({ version: newest })),
            }),
          );
        return {
          message:
            suggestion === null
              ? "They say this already, so nothing was suggested."
              : `Waits for a person in Settings > Products > ${owner.name}. Tell them so, and what would change. Until they approve it, follow the instructions as they are.`,
        };
      }),
    }),
  };
});
