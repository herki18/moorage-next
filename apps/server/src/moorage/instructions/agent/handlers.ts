import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { makeCallingAgent } from "../../callingAgent.ts";
import { keepsProducts } from "../../products/home.ts";
import * as InstructionStore from "../../products/InstructionStore.ts";
import * as ThreadInstructions from "../ThreadInstructions.ts";
import { makeThreadPlace } from "../threadPlace.ts";
import {
  InstructionsKeptElsewhereError,
  InstructionsNotOfThreadError,
  InstructionsOutdatedError,
  InstructionsToolkit,
} from "./tools.ts";

const make = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(InstructionStore.InstructionStore);
  const threadInstructions = yield* Effect.serviceOption(ThreadInstructions.ThreadInstructions);
  const keeps = yield* keepsProducts;
  const threadPlace = yield* makeThreadPlace;
  const caller = yield* makeCallingAgent("Instructions");

  /** The store, the calling agent, and what its thread's Product and Projects say now. */
  const here = Effect.fn("InstructionsTools.here")(function* () {
    // Before the capability, which a linked computer never grants and which would not say why.
    if (!keeps) return yield* new InstructionsKeptElsewhereError();
    yield* McpInvocationContext.requireMcpCapability("work");
    if (Option.isNone(store) || Option.isNone(threadInstructions))
      return yield* new MoorageProductsUnavailableError({ operation: "open" });
    const agent = yield* caller();
    const owners = yield* threadPlace(agent.threadId).pipe(
      Effect.flatMap((place) =>
        place === null
          ? Effect.succeed([])
          : threadInstructions.value.ownersAt(store.value, place.folders),
      ),
      Effect.mapError((cause) => new MoorageProductsUnavailableError({ operation: "read", cause })),
    );
    return { agent, owners, store: store.value };
  });

  return {
    instructions_read: McpToolAccess.reads(() =>
      Effect.map(here(), ({ owners }) => ({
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
      })),
    ),
    instructions_suggest: McpToolAccess.writesWithCapability(
      ({ kind, slug, version, text, reason }) =>
        Effect.gen(function* () {
          const { agent, owners, store: kept } = yield* here();
          const owner = owners.find((entry) => entry.kind === kind && entry.slug === slug);
          if (owner === undefined) return yield* new InstructionsNotOfThreadError({ slug });
          const suggestion = yield* kept
            .suggest(
              {
                owner: { kind, slug },
                text,
                reason,
                base: version,
                threadId: agent.threadId,
              },
              agent.actor,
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
    ),
  } satisfies McpToolAccess.Handlers<typeof InstructionsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(InstructionsToolkit, make);
