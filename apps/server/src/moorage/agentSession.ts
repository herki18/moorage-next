import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpCapability } from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ReceivedCopies from "./copies/ReceivedCopies.ts";
import { agentRules } from "./rules/agentRules.ts";
import * as SessionSkills from "./skills/sessionSkills.ts";
import { hasPerson, openedByAgent } from "./startedByAgent.ts";
import * as WorkStore from "./work/WorkStore.ts";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;
type RuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy;

/** What an agent's session gets from Moorage Next: tools, rules and managed skills. */
export const make = Effect.fnUntraced(function* (
  options: Parameters<typeof SessionSkills.make>[0],
) {
  const skills = yield* SessionSkills.make(options);
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const keepsWork = Option.isSome(yield* Effect.serviceOption(WorkStore.WorkStore));
  const received = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);

  /** What this server itself gives, for as long as it runs. */
  const capabilities: ReadonlyArray<McpCapability> = [
    ...(keepsWork ? (["work", "project-code"] as const) : []),
    ...skills.capabilities,
  ];

  const withRules = Effect.fnUntraced(function* (
    runtime: Runtime,
    threadId: ThreadId,
    thread: OrchestrationV2AppThread,
    runtimePolicy: RuntimePolicy,
  ) {
    const session = yield* mcpSessions.read(threadId);
    const helper = openedByAgent(thread)
      ? yield* threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell === null || !hasPerson(shell)),
          Effect.orElseSucceed(() => true),
        )
      : isDelegatedAppThread(thread);
    const rules = agentRules({
      driver: runtime.driver,
      capabilities: session?.capabilities,
      helper,
      linked: !keepsWork,
    });
    if (rules.length === 0) return runtimePolicy;
    // First, as an agent whose entries are numbered then keeps the same number for each of these.
    return {
      ...runtimePolicy,
      productInstructions: [...rules, ...(runtimePolicy.productInstructions ?? [])],
    };
  });

  return {
    ...skills,
    /**
     * What a session must have, or it gets new credentials. It leaves out what a main server adds:
     * hearing of one, or losing it, must never restart an agent.
     */
    capabilities,

    /** What a new session gets. */
    offered: Effect.gen(function* () {
      const main = Option.isNone(received) ? null : yield* received.value.mainServer;
      return main === null
        ? capabilities
        : [...capabilities, "work" as const, "skills-propose" as const];
    }),

    /**
     * A thread that loads, also to be forked. Copilot's instructions belong to the loaded session, so
     * without the same text here the next turn would load it a second time.
     */
    forThread: Effect.fn("agentSession.forThread")(function* <
      Input extends {
        readonly threadId?: ThreadId | undefined;
        readonly providerThread?: OrchestrationV2ProviderThread | undefined;
        readonly sourceProviderThread?: OrchestrationV2ProviderThread | undefined;
        readonly runtimePolicy?: RuntimePolicy | undefined;
      },
    >(runtime: Runtime, input: Input): Effect.fn.Return<Input> {
      const { runtimePolicy } = input;
      const threadId =
        input.threadId ?? (input.providerThread ?? input.sourceProviderThread)?.appThreadId;
      if (runtimePolicy === undefined || threadId == null) return input;
      const thread = yield* threads.getThread(threadId).pipe(Effect.option);
      if (Option.isNone(thread)) return input;
      const policy = yield* skills.forThread(runtime, threadId, runtimePolicy);
      return {
        ...input,
        runtimePolicy: yield* withRules(runtime, threadId, thread.value, policy),
      };
    }),

    /** The turn with our rules, what people wrote for its Projects, and its managed skills. */
    forTurn: Effect.fn("agentSession.forTurn")(function* <
      Input extends Pick<ProviderAdapter.ProviderAdapterTurnInput, "appThread"> &
        Parameters<typeof skills.forTurn>[1],
    >(runtime: Runtime, input: Input): Effect.fn.Return<Input> {
      const turn = yield* skills.forTurn(runtime, input);
      return {
        ...turn,
        runtimePolicy: yield* withRules(
          runtime,
          input.threadId,
          input.appThread,
          turn.runtimePolicy,
        ),
      };
    }),
  };
});
