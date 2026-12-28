import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

/**
 * What an update's drain held on one thread was never its sender's to release, so recovery starts
 * it by itself after the update, whoever sent it. Recovery's own rules decide about all else, and
 * also about a held run that cannot start: its message then waits in the queue for its sender.
 */
export function drainHeldRuns(input: {
  /** Whether a drain held messages at all; without one nothing here does anything. */
  readonly isHeld: boolean;
  readonly trigger: "startup" | "shutdown";
  readonly unstartedRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly queuedRuns: ReadonlyArray<OrchestrationV2Run>;
  readonly bufferedMessageIds: ReadonlySet<MessageId>;
  /** What recovery puts back in the queue for review. A held run's message is taken out of it. */
  readonly retryableMessageIds: Set<MessageId>;
  readonly isBlocked: (run: OrchestrationV2Run) => boolean;
}) {
  const { bufferedMessageIds, retryableMessageIds, trigger } = input;
  const isOwn = (run: OrchestrationV2Run) =>
    input.isHeld && !bufferedMessageIds.has(run.userMessageId);
  const unstarted = input.unstartedRuns.filter(
    (run) =>
      isOwn(run) &&
      // One still being prepared was not held: it waits in the queue, as after any stop.
      run.status !== "preparing" &&
      run.usageLimitContinuationOfRunId === undefined,
  );
  const queued = input.queuedRuns.filter(
    (run) =>
      isOwn(run) && run.queueHeld !== true && (trigger === "shutdown" || !input.isBlocked(run)),
  );
  const held = new Set([...unstarted, ...queued].map((run) => run.id));
  for (const run of unstarted) retryableMessageIds.delete(run.userMessageId);

  return {
    has: (run: OrchestrationV2Run) => held.has(run.id),
    /** The runs to start: what recovery chose, and at startup also what was held. */
    toStart: (chosen: ReadonlyArray<OrchestrationV2Run>) => [
      ...chosen.filter((run) => !held.has(run.id)),
      ...(trigger === "startup" ? unstarted : []),
    ],
    /** Once it is known which runs start: at startup the other held ones are recovery's again. */
    settle: (starting: ReadonlyArray<OrchestrationV2Run>) => {
      if (trigger === "shutdown") return;
      for (const run of unstarted) {
        if (starting.includes(run)) continue;
        held.delete(run.id);
        retryableMessageIds.add(run.userMessageId);
      }
    },
    /** Left as they are at shutdown, so that startup finds and starts them. */
    kept: trigger === "shutdown" ? unstarted : [],
  };
}
