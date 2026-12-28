import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { hasPerson, openedByAgent } from "./startedByAgent.ts";

const NAME_MAX = 120;

/**
 * The agent of a thread as our records keep it: its name carries the thread's title, because a
 * history shows only the name, and `thread` keeps where it ran for good.
 */
export const makeAgentActor = Effect.gen(function* () {
  const providers = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  return Effect.fn("moorage.agentActor")(function* (
    environmentId: EnvironmentId,
    thread: Pick<OrchestrationV2AppThread, "id" | "providerInstanceId"> & {
      readonly title: string | undefined;
    },
  ): Effect.fn.Return<MoorageWorkActor> {
    const { providerInstanceId } = thread;
    const instance = Option.isNone(providers)
      ? undefined
      : yield* providers.value.getInstance(providerInstanceId);
    const agent =
      instance?.displayName ||
      (instance === undefined ? undefined : PROVIDER_DISPLAY_NAMES[instance.driverKind]) ||
      providerInstanceId;
    const title = thread.title?.trim();
    const named = title ? `${agent} in “${title}”` : agent;
    return {
      type: "agent",
      name: named.length <= NAME_MAX ? named : `${named.slice(0, NAME_MAX - 2)}…”`,
      client: providerInstanceId.slice(0, NAME_MAX),
      thread: { environmentId, threadId: thread.id },
    };
  });
});

/** The agent whose thread calls a tool of ours, stamped on everything it changes. */
export const makeCallingAgent = Effect.fn("moorage.makeCallingAgent")(function* (tools: string) {
  const agentActor = yield* makeAgentActor;
  return Effect.fn("moorage.callingAgent")(function* () {
    const { environmentId, thread } = yield* McpInvocationContext.McpInvocationContext.pipe(
      Effect.flatMap((invocation) => McpInvocationContext.requireThreadScope(invocation, tools)),
    );
    const { threadId, providerInstanceId } = thread;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const actor = yield* agentActor(environmentId, {
      id: threadId,
      providerInstanceId,
      title: shell?.title,
    });
    const delegated = shell === null || isDelegatedAppThread(shell);
    // Only the whole thread says from where an agent opened it.
    const opened =
      !delegated && shell.createdBy === "agent" && !hasPerson(shell)
        ? yield* threads.getThreadRecords(threadId, []).pipe(
            Effect.map(({ thread: whole }) => openedByAgent(whole)),
            Effect.orElseSucceed(() => true),
          )
        : false;
    return {
      environmentId,
      threadId,
      actor,
      /**
       * Another agent started it, and what it is told is that agent's text. Also set when the thread
       * can't be read, so nothing says who did.
       */
      helper: delegated || opened,
    };
  });
});
