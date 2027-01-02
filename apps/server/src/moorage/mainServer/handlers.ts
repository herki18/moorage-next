import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { instructionsServed } from "../instructions/agent/served.ts";
import { keepsProducts } from "../products/home.ts";
import { skillsServed } from "../skills/agent/served.ts";
import { workServed } from "../work/agent/served.ts";
import * as AnsweredRequests from "./AnsweredRequests.ts";
import * as ChangeGate from "./ChangeGate.ts";
import { makeAmReady } from "./moveCheck.ts";
import type { AskingAgent, ServedRemotely } from "./Served.ts";
import { MainServerToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const encodeFailure = Schema.encodeEffect(OrchestratorMcpFailure);

const make = Effect.gen(function* () {
  const keeps = yield* keepsProducts;
  const asOneChange = yield* ChangeGate.makeAsOneChange;
  const amReady = yield* makeAmReady;
  const requests = yield* Effect.serviceOption(AnsweredRequests.AnsweredRequests);
  const all = new Map<string, ServedRemotely>(
    [
      ...Object.values(yield* workServed),
      ...Object.values(yield* skillsServed),
      ...Object.values(yield* instructionsServed),
    ].map((served) => [served.name, served]),
  );

  /** Only a link that may already do everything here. */
  const admitLink = Effect.fn("MainServer.admitLink")(function* () {
    const { client, linkedEnvironments, runtimeModeCeiling } =
      yield* McpInvocationContext.McpInvocationContext;
    if (client?.linked !== true) return yield* refused("Only a linked server may ask this.");
    if (
      client.access !== "full-access" ||
      linkedEnvironments === false ||
      // An administrator's limit holds for links too, as it does for copies.
      (runtimeModeCeiling !== undefined && runtimeModeCeiling !== "full-access")
    )
      return yield* refused(
        "This computer is linked without full access, so its agents can't use what is kept here. Link it again with full access.",
      );
  });

  /** Who a linked server asks for: it is believed about its agents. */
  const admit = Effect.fn("MainServer.admit")(function* (from: AskingAgent) {
    yield* admitLink();
    const { environmentId } = yield* McpInvocationContext.McpInvocationContext;
    if (!keeps) return yield* refused("This server keeps no Work Items or skills.");
    // An agent here has its own tools, which find out themselves who it is.
    if (from.thread.environmentId === environmentId)
      return yield* refused("That agent does not run on the linked computer.");
  });

  return {
    moorage_main_server_ready: McpToolAccess.reads((question) =>
      Effect.andThen(admitLink(), amReady(question)),
    ),
    moorage_main_server: McpToolAccess.writesWithCapability(
      ({ operation, requestId, from, input }) =>
        Effect.gen(function* () {
          yield* admit(from);
          const served = all.get(operation);
          if (served === undefined) return { outcome: "unknown" as const };
          const answer = served.answer(input, from);
          if (!served.writes) return yield* answer;
          if (Option.isNone(requests)) return yield* AnsweredRequests.unavailable;
          return yield* requests.value.once(
            requestId,
            // Every tool's failures include this one, so it arrives as the tool's own.
            asOneChange(answer).pipe(
              Effect.catch((failure) =>
                encodeFailure(failure).pipe(
                  Effect.orDie,
                  Effect.map((value) => ({ outcome: "refused" as const, value })),
                ),
              ),
            ),
          );
        }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MainServerToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MainServerToolkit, make);
