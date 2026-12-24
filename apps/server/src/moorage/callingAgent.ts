import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

const NAME_MAX = 120;

/**
 * The agent as our records keep it: its name carries the thread's title, because a history shows
 * only the name, and `thread` keeps where it ran for good.
 */
const agentActor = (input: {
  readonly agent: string;
  readonly client: string;
  readonly threadTitle: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): MoorageWorkActor => {
  const title = input.threadTitle?.trim();
  const named = title ? `${input.agent} in “${title}”` : input.agent;
  return {
    type: "agent",
    name: named.length <= NAME_MAX ? named : `${named.slice(0, NAME_MAX - 2)}…”`,
    client: input.client.slice(0, NAME_MAX),
    thread: { environmentId: input.environmentId, threadId: input.threadId },
  };
};

/** The agent whose thread calls a tool of ours, stamped on everything it changes. */
export const makeCallingAgent = Effect.fn("moorage.makeCallingAgent")(function* (tools: string) {
  const providers = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
  return Effect.fn("moorage.callingAgent")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
      Effect.flatMap((invocation) => McpInvocationContext.requireThreadScope(invocation, tools)),
    );
    const { threadId, providerInstanceId } = scope.thread;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const instance = Option.isNone(providers)
      ? undefined
      : yield* providers.value.getInstance(providerInstanceId);
    const agent =
      instance?.displayName ||
      (instance === undefined ? undefined : PROVIDER_DISPLAY_NAMES[instance.driverKind]) ||
      providerInstanceId;
    return {
      environmentId: scope.environmentId,
      threadId,
      actor: agentActor({
        agent,
        client: providerInstanceId,
        threadTitle: shell?.title,
        environmentId: scope.environmentId,
        threadId,
      }),
    };
  });
});
