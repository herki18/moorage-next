import {
  isCompactionCommandMessage,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";

export type SuggestionMessage = Pick<
  OrchestrationV2ConversationMessage,
  "role" | "text" | "runId" | "createdBy" | "creationSource" | "scheduledTaskId"
>;

const MAX_LAST_ANSWER = 4_000;
const MAX_EARLIER_ANSWER = 600;
const MAX_PERSON = 700;
const MAX_NOTICE = 200;
const EARLIER_TURNS = 5;
const OWN_WORDS = 8;
const MAX_OWN_WORDS = 160;
const MAX_SUGGESTION = 200;
const CUT = " […] ";

/** Keeps more of the end, where an answer asks its question and says what comes next. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor((limit - CUT.length) / 4);
  const tail = limit - CUT.length - head;
  // `toWellFormed`: half an emoji at a cut would be a character that a provider's JSON refuses.
  return `${text.slice(0, head)}${CUT}${text.slice(-tail)}`.toWellFormed();
}

export const isPersonsMessage = (message: SuggestionMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  (message.creationSource === "web" || message.creationSource === "mobile");

/** Long code and logs say little about what comes next and push out what does. */
const withoutLongCode = (text: string) =>
  text.replace(/^(\s*)(```|~~~)[^\n]*\n([\s\S]*?)^\s*\2\s*$/gmu, (block: string) =>
    block.split("\n").length > 10 ? "[code]" : block,
  );

/**
 * The conversation as a small model needs it: its subject, the person's way of writing, the latest
 * turns and most of the last answer. Null when there is no answer to follow.
 */
export function buildSuggestionPrompt(input: {
  /** In the order they were sent. */
  readonly messages: ReadonlyArray<SuggestionMessage>;
  readonly projectTitle: string | undefined;
  readonly threadTitle: string;
}): string | null {
  const messages = input.messages.filter(
    (message) =>
      (message.role === "assistant" || message.role === "user") &&
      message.text.trim() !== "" &&
      !isCompactionCommandMessage(message) &&
      !isAttachmentOnlyBootstrapPrompt(message.text),
  );
  const lastAnswer = messages.findLastIndex(({ role }) => role === "assistant");
  if (lastAnswer < 0 || messages.slice(lastAnswer + 1).some(isPersonsMessage)) return null;

  // An agent reports while it works. Only what it said last in a turn is its answer.
  const spoken = messages.slice(0, lastAnswer + 1).filter((message, index, all) => {
    const next = all[index + 1];
    return !(message.role === "assistant" && next?.role === "assistant");
  });
  const person = spoken.filter(isPersonsMessage);
  const starts = spoken.flatMap(({ role }, index) => (role === "user" ? [index] : []));
  const recent = spoken.slice(starts.at(-EARLIER_TURNS) ?? 0);

  const lines = recent.map((message) => {
    const text = withoutLongCode(assistantCitationsToPlainText(message.text)).trim();
    if (message.role === "assistant") {
      return `AGENT: ${shorten(text, message === recent.at(-1) ? MAX_LAST_ANSWER : MAX_EARLIER_ANSWER)}`;
    }
    return isPersonsMessage(message)
      ? `PERSON: ${shorten(text, MAX_PERSON)}`
      : `NOTICE (sent by the app, not the person): ${shorten(text, MAX_NOTICE)}`;
  });
  const ownWords = person
    .filter((message) => message.text.length <= MAX_OWN_WORDS && !recent.includes(message))
    .slice(-OWN_WORDS)
    .map(({ text }) => `- ${text.trim().replace(/\s+/gu, " ")}`);

  return [
    `You write what a person types next to their coding agent, so that their app can offer it as a ready reply. Put only that message in "transcription".`,
    `How to write it:
- As the person, in their language, tone, spelling and use of capitals. At most 20 words, one line.
- Answer what the agent asked or offered last. Where it recommends something, take that. Where it asks several things, answer the ones the conversation already settles.
- If it asked nothing, give the next step the person most likely wants: what the agent offered, what is left undone (such as an uncommitted change), the next part of the work, or a check of the result.
- Be specific to this conversation. Never write as the agent, never copy a NOTICE, and add no quotes or explanation.
- They can change or ignore it, so a likely guess is better than nothing. Write NONE only when the conversation has clearly ended.`,
    `${input.projectTitle ? `Project: ${input.projectTitle}\n` : ""}Conversation: ${input.threadTitle}`,
    ...(ownWords.length > 0
      ? [`Earlier short messages of this person, for their style:\n${ownWords.join("\n")}`]
      : []),
    `The latest messages:\n${lines.join("\n\n")}`,
    `Now write the person's next message.`,
  ].join("\n\n");
}

const AGENTS_VOICE =
  /^(?:would you like|do you want me|should i|shall i|let me know|is there anything|how can i help)\b/iu;
const NOTHING = /^(?:none|n\/a|null|no (?:clear )?(?:suggestion|follow-?up|next step)s?)\b[.!]?$/iu;
const NOTICE = /^(?:\[T3 Code|Delegated task ["“]|Update on pull request #|<)/u;

/** The model's reply as a message worth offering, or null. */
export function readSuggestion(reply: string, lastOwnMessage: string | undefined): string | null {
  const text = reply
    // Small models sometimes go on and close the field they were asked to fill.
    .replace(/<\/\w[\s\S]*$/u, "")
    .trim()
    .replace(/^(?:PERSON|USER):\s*/u, "")
    .replace(/^["“'‘](.*)["”'’]$/su, "$1")
    .trim();
  return !/[\p{L}\p{N}]/u.test(text) ||
    /[\p{Cc}]/u.test(text) ||
    text.length > MAX_SUGGESTION ||
    NOTHING.test(text) ||
    NOTICE.test(text) ||
    AGENTS_VOICE.test(text) ||
    text.toLowerCase() === lastOwnMessage?.trim().toLowerCase()
    ? null
    : text;
}
