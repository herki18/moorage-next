import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

const KEPT_THREADS = 200;
const KEPT_MESSAGES = 20;

/** What the apps put into a message for a reply, a quote or an attachment. */
const APP_LINK = /!?\[(?:\\.|[^\]\\])*\]\((t3-(?:context|citation):[^\s)]*)\)/g;

/** Without those: their names can be the agent's own words. A comment on a quote is the person's. */
const withoutAppLinks = (text: string): string =>
  text
    .replace(
      APP_LINK,
      (_, href: string) => `\n${parseAssistantCitationHref(href)?.comment ?? ""}\n`,
    )
    .trim();

const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/["`\u00ab\u00bb\u2018-\u201f\u2039\u203a\u300c-\u300f]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * In every script, once full-width marks are plain ones, without the quotes, brackets and list or
 * line marks around a sentence. A minus or what is struck out stays: it changes what is said.
 */
const sentencesOf = (text: string): ReadonlyArray<string> =>
  text
    .normalize("NFKC")
    .split(/[\p{Sentence_Terminal}\r\n]+/u)
    .map((sentence) =>
      plain(sentence).replace(/^(?:[\s'()[\]*_>#,;:]|- )+|[\s'()[\]*_,;:]+$/gu, ""),
    )
    .filter((sentence) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(sentence));

const segmenter = new Intl.Segmenter("en", { granularity: "word" });
/** Also of a script that writes no spaces, and without quotes, line marks and end marks. */
const wordsOf = (text: string): ReadonlyArray<string> =>
  Array.from(segmenter.segment(plain(text).replaceAll("_", " "))).flatMap(
    ({ isWordLike, segment }) =>
      isWordLike === true || /\p{Extended_Pictographic}/u.test(segment) ? [segment] : [],
  );
export const countWords = (text: string): number => wordsOf(text).length;

/**
 * Whether a person's message says these sentences. Whole ones only: "publish it" is not what "don't
 * publish it" says.
 */
export function saysSentences(message: string, words: string): boolean {
  // What a person quotes from the agent is not theirs.
  const said = sentencesOf(withoutAppLinks(message).replace(/^\s*>.*$/gm, ""));
  const quoted = sentencesOf(withoutAppLinks(words));
  return (
    quoted.length > 0 &&
    said.some((_, start) => quoted.every((sentence, at) => said[start + at] === sentence))
  );
}

/** Whether a text has these words one after the other somewhere, whatever stands around them. */
export const containsWords = (text: string, words: string): boolean => {
  const all = wordsOf(text);
  const wanted = wordsOf(words);
  return (
    wanted.length > 0 &&
    all.some((_, start) => wanted.every((word, at) => all[start + at] === word))
  );
};

/**
 * What people typed in the apps, noted as it arrives. The stored messages can't tell: there an agent
 * can edit a waiting message, a promoted one gets a new time, and an answer holds the agent's own
 * question. It lasts until the server stops, and then a person has to say it again.
 */
export class PersonWords extends Context.Service<
  PersonWords,
  {
    /**
     * For commands that come from an app, and from nowhere else. Changing or removing a message takes
     * back all that was said before: the person may have changed their mind.
     */
    readonly hear: (command: OrchestrationV2Command) => Effect.Effect<void>;
    /** The newest message in the thread after `since` with these sentences, or null. */
    readonly said: (input: {
      readonly threadId: ThreadId;
      readonly words: string;
      readonly since: number;
    }) => Effect.Effect<string | null>;
  }
>()("t3/moorage/skills/PersonWords") {}

export const layer = Layer.sync(PersonWords, () => {
  const byThread = new Map<
    ThreadId,
    ReadonlyArray<{ readonly text: string; readonly at: number }>
  >();
  return PersonWords.of({
    hear: Effect.fnUntraced(function* (command) {
      if (
        command.type === "queued-run.edit" ||
        command.type === "queued-run.cancel" ||
        command.type === "checkpoint.rollback"
      )
        byThread.delete(command.threadId);
      const typed =
        command.type === "queued-run.edit" ||
        // The text of a guest's message is theirs, passed on by the person who shares the thread.
        (command.type === "message.dispatch" && command.guestMessageId === undefined);
      if (!typed) return;
      const { threadId } = command;
      const text = withoutAppLinks(command.text);
      const at = yield* Clock.currentTimeMillis;
      const kept = [...(byThread.get(threadId) ?? []), { text, at }].slice(-KEPT_MESSAGES);
      byThread.delete(threadId);
      byThread.set(threadId, kept);
      const [oldest] = byThread.keys();
      if (byThread.size > KEPT_THREADS && oldest !== undefined) byThread.delete(oldest);
    }),
    said: Effect.fn("PersonWords.said")(({ threadId, words, since }) =>
      Effect.sync(
        () =>
          byThread
            .get(threadId)
            ?.findLast(({ text, at }) => at > since && saysSentences(text, words))?.text ?? null,
      ),
    ),
  });
});

/** A person's message that decides on a suggestion, or why there is none, for the agent to read. */
export const makeTypedSinceSuggested = Effect.gen(function* () {
  const personWords = yield* Effect.serviceOption(PersonWords);
  return Effect.fn("PersonWords.typedSinceSuggested")(function* (input: {
    readonly threadId: ThreadId;
    readonly words: string;
    /**
     * For how long it has waited, as the main server just answered. Two computers' clocks differ, so
     * it never says since when; counted from now, that is never earlier than the suggestion.
     */
    readonly forMs: number;
  }) {
    const { threadId, words, forMs } = input;
    const since = (yield* Clock.currentTimeMillis) - forMs;
    const said = Option.isNone(personWords)
      ? null
      : yield* personWords.value.said({ threadId, words, since });
    return (
      said ??
      (yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "The person has not typed that sentence here since the suggestion was made. Pass their whole sentence. If there is none, say what it changes, ask in your reply and not with a question tool, and end your turn. Never answer for them.",
      }))
    );
  });
});
