import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";

/** The models that queued messages were given on purpose; the others follow the thread. */
export function pickedQueuedModels(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> | null | undefined,
): ReadonlyArray<ModelSelection> {
  const queued = projection?.runs.filter((run) => run.status === "queued") ?? [];
  if (!projection || queued.length === 0) return [];
  const following = new Set(
    projection.messages.flatMap((message) =>
      message.followsThreadSelection === true ||
      message.delegatedCompletion !== undefined ||
      message.notification !== undefined
        ? [message.id]
        : [],
    ),
  );
  return queued.flatMap((run) => (following.has(run.userMessageId) ? [] : [run.modelSelection]));
}

/**
 * The model to send with a message to an existing thread. Undefined when it is the thread's own:
 * naming it would keep the message on that account after the thread moves to another one.
 */
export function messageModelSelection(input: {
  readonly pick: ModelSelection | null | undefined;
  readonly thread: ModelSelection;
  /** The models of messages waiting ahead; another one changes the thread before this message. */
  readonly ahead: ReadonlyArray<ModelSelection>;
}): ModelSelection | undefined {
  const { pick, thread, ahead } = input;
  if (!pick) return undefined;
  const follows =
    draftModelPickMatchesThread(pick, thread) &&
    ahead.every((selection) => draftModelPickMatchesThread(selection, thread));
  return follows ? undefined : pick;
}
