import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { agentRules } from "./rules/agentRules.ts";
import * as SessionSkills from "./skills/sessionSkills.ts";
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

  const withRules = Effect.fnUntraced(function* (
    runtime: Runtime,
    threadId: ThreadId,
    thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
    runtimePolicy: RuntimePolicy,
  ) {
    const session = yield* mcpSessions.read(threadId);
    const rules = agentRules({
      driver: runtime.driver,
      capabilities: session?.capabilities,
      helper: isDelegatedAppThread(thread),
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
    capabilities: [...(keepsWork ? (["work"] as const) : []), ...skills.capabilities],

    /**
     * A thread that loads. Copilot's instructions belong to the loaded session, so without the rules
     * here its first turn would load it a second time.
     */
    forThread: Effect.fn("agentSession.forThread")(function* <
      Input extends {
        readonly threadId?: ThreadId | undefined;
        readonly runtimePolicy?: RuntimePolicy | undefined;
      },
    >(runtime: Runtime, input: Input): Effect.fn.Return<Input> {
      const { runtimePolicy, threadId } = input;
      if (runtimePolicy === undefined || threadId === undefined) return input;
      const thread = yield* threads.getThread(threadId).pipe(Effect.option);
      return Option.isNone(thread)
        ? input
        : {
            ...input,
            runtimePolicy: yield* withRules(runtime, threadId, thread.value, runtimePolicy),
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
