import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { instructionsServed } from "../instructions/agent/served.ts";
import { skillsServed } from "../skills/agent/served.ts";
import { workServed } from "../work/agent/served.ts";
import * as AnsweredRequests from "./AnsweredRequests.ts";
import * as MainServerChoice from "./MainServerChoice.ts";
import type { AskingAgent, ServedRemotely } from "./Served.ts";
import { MainServerToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const make = Effect.gen(function* () {
  const isMain = yield* MainServerChoice.makeIsMainServer;
  const choice = yield* Effect.serviceOption(MainServerChoice.MainServerChoice);
  const requests = yield* Effect.serviceOption(AnsweredRequests.AnsweredRequests);
  const all = new Map<string, ServedRemotely>(
    [
      ...Object.values(yield* workServed),
      ...Object.values(yield* skillsServed),
      ...Object.values(yield* instructionsServed),
    ].map((served) => [served.name, served]),
  );

  /** Who a linked server asks for. Only a link that may already do everything here is believed. */
  const admit = Effect.fn("MainServer.admit")(function* (from: AskingAgent) {
    const { client, environmentId, linkedEnvironments, runtimeModeCeiling } =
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
    if (!(yield* isMain)) {
      const main = Option.isNone(choice) ? null : (yield* choice.value.current).main;
      return yield* refused(
        main === null
          ? "This server keeps no Work Items or skills."
          : `This server is not the main server: that is ${main.label} now. Ask the person to link this computer with ${main.label} in Settings > Environments, in both directions and with full access.`,
      );
    }
    // An agent here has its own tools, which find out themselves who it is.
    if (from.thread.environmentId === environmentId)
      return yield* refused("That agent does not run on the linked computer.");
  });

  return {
    moorage_main_server: McpToolAccess.writesWithCapability(
      ({ operation, requestId, from, input }) =>
        Effect.gen(function* () {
          yield* admit(from);
          const served = all.get(operation);
          if (served === undefined) return { outcome: "unknown" as const };
          const answer = served.answer(input, from);
          if (!served.writes) return yield* answer;
          if (Option.isNone(requests)) return yield* AnsweredRequests.unavailable;
          return yield* requests.value.once(requestId, answer);
        }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MainServerToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MainServerToolkit, make);
