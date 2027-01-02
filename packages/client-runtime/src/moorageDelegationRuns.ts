import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { copySorted } from "@t3tools/shared/Array";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { collectDelegations, type Delegation } from "./moorageDelegation.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";

type Subagent = Pick<
  OrchestrationV2Subagent,
  | "id"
  | "runId"
  | "driver"
  | "providerInstanceId"
  | "childThreadId"
  | "model"
  | "modelSelection"
  | "status"
  | "completionDelivery"
  | "title"
  | "startedAt"
  | "updatedAt"
>;

export type HelperState = "working" | "done" | "stopped" | "out-of-limit";

export interface DelegationHelper {
  readonly id: string;
  readonly childThreadId: ThreadId | null;
  readonly title: string | null;
  readonly providerInstanceId: string;
  readonly model: string | null;
  /** Null when it was started without one, so it ran at the model's default. */
  readonly effort: string | null;
  readonly state: HelperState;
}

export interface DelegationResult {
  readonly delegation: Delegation;
  /** Where the message has it. */
  readonly at: number;
  readonly helpers: ReadonlyArray<DelegationHelper>;
  /** How many were asked for and never started. Known only once the agent won't go on by itself. */
  readonly missing: number;
  /** Set when the agent that was asked stopped at its own usage limit, with its reset if known. */
  readonly agentLimit: { readonly resetAt: string | null } | null;
}

/** The part of a run that is read here. */
type Run = Pick<OrchestrationV2Run, "id" | "ordinal" | "userMessageId" | "status" | "rootNodeId">;

const effortOf = ({ modelSelection }: Subagent) => {
  const option = modelSelection?.options?.find(({ id }) =>
    REASONING_EFFORT_OPTION_IDS.includes(id),
  );
  return typeof option?.value === "string" ? option.value : null;
};

/**
 * Whether the agent still hears from a subagent, and may then start more. Between its end and the
 * agent's next turn the server still owes the result, as in its `subagentHoldsCompletion`.
 */
const isAwaited = ({ status, completionDelivery }: Subagent) =>
  isOrchestrationV2WorkActive(status) ||
  (status !== "idle" &&
    (completionDelivery?.state === "pending" || completionDelivery?.state === "claimed"));

/** The runs a message set off: its own, and those the agent went on with before the next message. */
function runsOf(
  message: { readonly id: string; readonly runId?: string | null | undefined },
  runs: ReadonlyArray<Run>,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "createdBy">>,
) {
  const first =
    runs.find((run) => run.userMessageId === message.id) ??
    runs.find((run) => run.id === message.runId);
  if (!first) return [];
  const asked = new Set(messages.filter((each) => each.createdBy === "user").map(({ id }) => id));
  const later = copySorted(
    runs.filter((run) => run.ordinal > first.ordinal),
    (left, right) => left.ordinal - right.ordinal,
  );
  const next = later.findIndex((run) => asked.has(run.userMessageId));
  return [first, ...(next < 0 ? later : later.slice(0, next))];
}

/**
 * What became of the work a message hands over: for each delegation in its text, the subagents the
 * agent started for it. Null when it hands over none, or its turn is not loaded.
 */
export function delegationResults(input: {
  readonly message: {
    readonly id: string;
    readonly runId?: string | null | undefined;
    readonly text: string;
    readonly createdAt: string;
  };
  readonly runs: ReadonlyArray<Run>;
  readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  readonly messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "createdBy">>;
  readonly subagents: ReadonlyArray<Subagent>;
  /** The provider an "any account" id stands for. */
  readonly anyDriver: (instanceId: string) => ProviderDriverKind | null;
  readonly isOutOfLimit: (childThreadId: ThreadId) => boolean;
}): ReadonlyArray<DelegationResult> | null {
  const written = collectDelegations(input.message.text);
  const delegations = written.map((found) => found.delegation);
  if (delegations.length === 0) return null;
  const runs = runsOf(input.message, input.runs, input.messages);
  if (runs.length === 0) return null;
  const runIds = new Set<string>(runs.map(({ id }) => id));
  // A message sent into a running turn only set off what started after it.
  const sentAt =
    runs[0]!.userMessageId === input.message.id ? 0 : Date.parse(input.message.createdAt);
  // A follow-up to a subagent is a record of its own, so one conversation counts once.
  const started = new Map<string, Subagent>();
  for (const subagent of input.subagents) {
    if (subagent.runId === null || !runIds.has(subagent.runId)) continue;
    const at = DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
    if (at < sentAt) continue;
    started.set(subagent.childThreadId ?? subagent.id, subagent);
  }
  const unclaimed = new Set(started.values());
  const claim = (fits: (subagent: Subagent) => boolean, most: number) => {
    const claimed = [...unclaimed].filter(fits).slice(0, most);
    for (const subagent of claimed) unclaimed.delete(subagent);
    return claimed;
  };
  const onAccount = (delegation: Delegation) => {
    const driver = input.anyDriver(delegation.instanceId);
    return (subagent: Subagent) =>
      driver === null
        ? subagent.providerInstanceId === delegation.instanceId
        : subagent.driver === driver;
  };
  const modelOf = (subagent: Subagent) => subagent.modelSelection?.model ?? subagent.model;
  const claimed = delegations.map((delegation) => {
    const here = onAccount(delegation);
    return claim(
      (subagent) => here(subagent) && modelOf(subagent) === delegation.model,
      delegation.count,
    );
  });
  const settled =
    runs.every(({ status }) => SETTLED_RUNS.has(status)) && ![...started.values()].some(isAwaited);
  // It may have gone on after a limit, so only how its last run ended counts.
  const failure = latestRootProviderFailure(runs.at(-1)!, input.turnItems);
  const agentLimit = failure?.class === "usage_limit" ? { resetAt: failure.resetAt ?? null } : null;
  return delegations.map((delegation, index) => {
    // Those that went elsewhere than asked stand in for the missing ones. Any more are the agent's
    // own, for other work.
    const others = claim(() => true, delegation.count - claimed[index]!.length);
    const helpers = [...claimed[index]!, ...others].map((subagent): DelegationHelper => ({
      id: subagent.id,
      childThreadId: subagent.childThreadId,
      title: subagent.title,
      providerInstanceId: subagent.providerInstanceId,
      model: modelOf(subagent),
      effort: effortOf(subagent),
      state:
        subagent.childThreadId !== null && input.isOutOfLimit(subagent.childThreadId)
          ? "out-of-limit"
          : isOrchestrationV2WorkActive(subagent.status)
            ? "working"
            : subagent.status === "completed" || subagent.status === "idle"
              ? "done"
              : "stopped",
    }));
    return {
      delegation,
      at: written[index]!.start,
      helpers,
      missing: settled ? Math.max(0, delegation.count - helpers.length) : 0,
      agentLimit,
    };
  });
}

const SETTLED_RUNS: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
