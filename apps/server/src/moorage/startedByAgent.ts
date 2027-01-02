import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

type Origin = Pick<
  OrchestrationV2AppThread,
  "createdBy" | "delegatedFrom" | "launchedFrom" | "lineage"
>;

/**
 * The thread this one was started from, unless a person or a schedule started it: with
 * `environmentId` when that is on another computer. A fork starts with the conversation of its
 * source, also one a person made.
 */
export const threadAbove = ({
  delegatedFrom,
  launchedFrom,
  lineage: { parentThreadId, relationshipToParent },
}: Origin): (OrchestrationV2ThreadReference & { readonly inherits: boolean }) | undefined => {
  if (delegatedFrom != null) return { ...delegatedFrom, inherits: false };
  if (launchedFrom != null) return { ...launchedFrom, inherits: false };
  return parentThreadId === null
    ? undefined
    : { threadId: parentThreadId, inherits: relationshipToParent === "fork" };
};

/** An agent of another thread opened it or forked it, as a thread of its own. */
export const openedByAgent = (thread: Origin): boolean =>
  !isDelegatedAppThread(thread) &&
  (thread.launchedFrom != null ||
    (thread.createdBy === "agent" && thread.lineage.relationshipToParent === "fork"));

/** Whether a person has typed in it, which makes such a thread theirs. */
export const hasPerson = (
  shell: Pick<OrchestrationV2ThreadShell, "latestUserAuthoredMessageAt">,
): boolean => shell.latestUserAuthoredMessageAt != null;
