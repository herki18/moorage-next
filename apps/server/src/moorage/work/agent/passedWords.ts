import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { makeAgentActor } from "../../callingAgent.ts";
import * as PersonWords from "../../skills/PersonWords.ts";

/** More helpers under helpers than anybody starts. */
const MAX_STARTERS = 20;

const refused = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Another agent started you, so you can decide on an item only with the person's own words. Pass as `words` a whole sentence the person typed, as your task quotes it. If your task quotes none, leave the item as it is and say in your result that it waits for the person's yes. The agent that started you can also decide itself, or send you the sentence with t3_thread_send.",
});

/**
 * Whether a person typed this message. An agent can change one that waits in a queue, so a changed
 * one counts only by what `PersonWords` heard. An answer to a question holds the agent's own text.
 */
const isTyped = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.idleCompaction === undefined &&
  message.context?.guest === undefined &&
  !message.id.startsWith("async-answer:") &&
  DateTime.Equivalence(message.createdAt, message.updatedAt);

/**
 * A helper's only counterpart is the agent that started it, so what it is told is nobody's yes. It
 * may decide on an item only with a sentence that a person typed in a thread it was started from, or
 * in its own, and that the agent that started it wrote to it.
 */
export const makePassedWords = Effect.gen(function* () {
  const personWords = yield* Effect.serviceOption(PersonWords.PersonWords);
  const agentActor = yield* makeAgentActor;

  const read = Effect.fnUntraced(function* (threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* threads.getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not read who typed the words of a decision.", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Could not check who typed these words, so nothing changed. Try again.",
          }),
      ),
    );
  });

  const typedIn = Effect.fnUntraced(function* (
    { id }: Pick<OrchestrationV2AppThread, "id">,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
    words: string,
  ) {
    if (
      messages.some((message) => isTyped(message) && PersonWords.saysSentences(message.text, words))
    ) {
      return true;
    }
    return (
      Option.isSome(personWords) &&
      (yield* personWords.value.said({ threadId: id, words, since: 0 })) !== null
    );
  });

  /** Undefined when nobody passed words on. Else a note for the item's history that says who did. */
  return Effect.fn("WorkTools.passedWords")(function* (
    agent: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly helper: boolean;
    },
    words: string | undefined,
  ) {
    const { environmentId, threadId, helper } = agent;
    if (!helper) return undefined;
    if (words === undefined) return yield* refused;
    const own = yield* read(threadId);
    if (yield* typedIn(own.thread, own.messages, words)) return undefined;
    const told = own.messages.some(
      (message) => message.createdBy === "agent" && PersonWords.containsWords(message.text, words),
    );
    if (!told) return yield* refused;
    let at = own.thread;
    let starter: OrchestrationV2AppThread | undefined;
    for (let up = 0; up < MAX_STARTERS; up++) {
      const { parentThreadId } = at.lineage;
      if (parentThreadId === null) break;
      const above = yield* read(parentThreadId);
      at = above.thread;
      starter ??= at;
      if (yield* typedIn(at, above.messages, words)) {
        const { name } = yield* agentActor(environmentId, starter);
        return `The person's words are from the thread “${at.title}”, and ${name} passed them on.`;
      }
    }
    return yield* refused;
  });
});
