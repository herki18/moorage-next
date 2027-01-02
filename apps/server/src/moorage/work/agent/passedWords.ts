import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { makeAgentActor } from "../../callingAgent.ts";
import * as PersonWords from "../../skills/PersonWords.ts";
import { threadAbove } from "../../startedByAgent.ts";

/** More helpers under helpers than anybody starts. */
const MAX_STARTERS = 20;

/** Up to this many words, such as "yes, do it", say nothing about what they answer. */
const SHORT = 3;

const refused = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Another agent started this thread, so you can decide on an item only with the person's own words. Pass as `words` a whole sentence the person typed, as your task quotes it. A short one such as “yes” counts only while it is in the newest message they typed there. If your task quotes none, leave the item as it is and say in your result that it waits for the person's yes. The agent that started you can also decide itself, or send you the sentence with t3_thread_send.",
});

/** A person's message, but for an answer to a question, which holds the agent's own text. */
const isPersons = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.idleCompaction === undefined &&
  message.context?.guest === undefined &&
  !isCompactionCommandMessage(message) &&
  !message.id.startsWith("async-answer:");

const newest = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
  messages.reduce<OrchestrationV2ConversationMessage | undefined>(
    (last, message) =>
      last !== undefined && DateTime.isGreaterThan(last.createdAt, message.createdAt)
        ? last
        : message,
    undefined,
  );

/**
 * What a helper is told are the words of the agent that started it, so they are nobody's yes. It may
 * decide on an item only with a sentence that a person typed in its own thread or in one above it,
 * and that each agent on the way wrote to the next one.
 */
export const makePassedWords = Effect.gen(function* () {
  const personWords = yield* Effect.serviceOption(PersonWords.PersonWords);
  const agentActor = yield* makeAgentActor;

  const read = Effect.fnUntraced(function* (threadId: ThreadId, until?: DateTime.Utc) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { messages, runs, thread } = yield* threads
      .getThreadRecords(threadId, ["messages", "runs"], {
        messageRoles: ["user"],
        runStatuses: ["cancelled", "rolled_back"],
      })
      .pipe(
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
    // Cancelled in the queue, or taken back by going to an earlier point.
    const gone = new Set(
      runs
        .filter(({ startedAt, status }) => status === "rolled_back" || startedAt === null)
        .map(({ id }) => id),
    );
    return {
      thread,
      messages: messages.filter(
        ({ createdAt, runId }) =>
          (runId === null || !gone.has(runId)) &&
          (until === undefined || !DateTime.isGreaterThan(createdAt, until)),
      ),
    };
  });

  const typedIn = Effect.fnUntraced(function* (
    { messages, thread }: Effect.Success<ReturnType<typeof read>>,
    words: string,
  ) {
    const persons = messages.filter(isPersons);
    const last = newest(persons);
    const counting =
      PersonWords.countWords(words) > SHORT ? persons : last === undefined ? [] : [last];
    const saying = counting.filter(({ text }) => PersonWords.saysSentences(text, words));
    // An agent can change a message that waits in a queue, so that needs what was heard from the app.
    if (saying.some((said) => DateTime.Equivalence(said.createdAt, said.updatedAt))) return true;
    return (
      saying.length > 0 &&
      Option.isSome(personWords) &&
      (yield* personWords.value.said({ threadId: thread.id, words, since: 0 })) !== null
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
    let at = yield* read(threadId);
    if (yield* typedIn(at, words)) return undefined;
    let starter: OrchestrationV2AppThread | undefined;
    for (let up = 0; up < MAX_STARTERS; up++) {
      const above = threadAbove(at.thread);
      if (above === undefined || above.environmentId !== undefined) break;
      const told = at.messages.some(
        ({ createdBy, text }) => createdBy === "agent" && PersonWords.containsWords(text, words),
      );
      if (!told && !above.inherits) break;
      at = yield* read(above.threadId, above.inherits ? at.thread.createdAt : undefined);
      starter ??= at.thread;
      if (yield* typedIn(at, words)) {
        const { name } = yield* agentActor(environmentId, starter);
        return `The person's words are from the thread “${at.thread.title}”, and ${name} passed them on.`;
      }
    }
    return yield* refused;
  });
});
