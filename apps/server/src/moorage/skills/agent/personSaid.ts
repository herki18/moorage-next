import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const RECENT_MESSAGES = 30;

/** Typed by a person in this chat: not by an agent, another thread, a schedule or the server. */
const isFromPerson = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.idleCompaction === undefined;

const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const isLetter = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** Whole words only: "no" is not in "now". */
export function quotes(message: string, words: string): boolean {
  const [text, quote] = [plain(message), plain(words)];
  if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(quote)) return false;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    const startsInWord = isLetter(quote[0]) && isLetter(text[at - 1]);
    const endsInWord = isLetter(quote.at(-1)) && isLetter(text[end]);
    if (!startsInWord && !endsInWord) return true;
  }
  return false;
}

/** The newest message with these words that a person wrote in the thread after `since`, or null. */
export const personSaid = Effect.fn("SkillTools.personSaid")(function* (input: {
  readonly threadId: ThreadId;
  readonly words: string;
  readonly since: number;
}) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { messages } = yield* threads.getThreadRecords(input.threadId, ["messages"], {
    messageRoles: ["user"],
    recentMessageLimit: RECENT_MESSAGES,
  });
  return (
    messages.findLast(
      (message) =>
        isFromPerson(message) &&
        DateTime.toEpochMillis(message.createdAt) > input.since &&
        quotes(message.text, input.words),
    )?.text ?? null
  );
});
