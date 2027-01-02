import { MoorageProductsUnavailableError } from "@t3tools/contracts/moorageProducts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { makeCallingAgent } from "../../callingAgent.ts";
import { makeAskMainServer } from "../../mainServer/askMainServer.ts";
import * as ThreadInstructions from "../ThreadInstructions.ts";
import { makeThreadPlace } from "../threadPlace.ts";
import { instructionsServed } from "./served.ts";
import { InstructionsToolkit } from "./tools.ts";

const make = Effect.gen(function* () {
  const ask = yield* makeAskMainServer;
  const main = yield* instructionsServed;
  const threadInstructions = yield* Effect.serviceOption(ThreadInstructions.ThreadInstructions);
  const threadPlace = yield* makeThreadPlace;
  const caller = yield* makeCallingAgent("Instructions");

  /** The calling agent, and the repositories of its thread's folders. */
  const here = Effect.fn("InstructionsTools.here")(function* () {
    yield* McpInvocationContext.requireMcpCapability("work");
    if (Option.isNone(threadInstructions))
      return yield* new MoorageProductsUnavailableError({ operation: "open" });
    const { actor, threadId } = yield* caller();
    const repositories = yield* threadPlace(threadId).pipe(
      Effect.flatMap((place) =>
        place === null
          ? Effect.succeed([])
          : threadInstructions.value.repositoriesOf(place.folders),
      ),
      Effect.mapError((cause) => new MoorageProductsUnavailableError({ operation: "read", cause })),
    );
    return { actor, repositories };
  });

  return {
    instructions_read: McpToolAccess.reads(() =>
      Effect.flatMap(here(), ({ actor, repositories }) => ask(main.read, { repositories }, actor)),
    ),
    instructions_suggest: McpToolAccess.writesWithCapability((input) =>
      Effect.flatMap(here(), ({ actor, repositories }) =>
        ask(main.suggest, { ...input, repositories }, actor),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof InstructionsToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(InstructionsToolkit, make);
