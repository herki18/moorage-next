// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous digest of texts in memory.
import * as NodeCrypto from "node:crypto";

import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  buildProductInstructions,
  type ProductInstructions,
  productInstructionsByKey,
  subagentInstructions,
} from "@t3tools/provider-core/server/moorageInstructions";
import type { ProviderAdapterForkThreadInput } from "@t3tools/provider-core/server/ProviderAdapter";
import { SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";

// Claude Code records the system prompt with a conversation's first request and sends that record
// until it compacts, whatever a later process starts with. So a conversation gets the first text in
// its system prompt and every later one beside a message. Each section is tracked by itself, or a
// change of one would send all of them again. Their digests are kept with those of the app notes.

type Instructions = ReadonlyArray<ProductInstructions> | undefined;
type Digests = ReadonlyMap<string, string>;

const KEY = "moorage:";
const digest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("base64url").slice(0, 22);

/** What a conversation holds that has all of these, for one without any app note. */
export const heldInstructions = (instructions: Instructions): Digests =>
  new Map(
    [...productInstructionsByKey(instructions)].map(([key, text]) => [KEY + key, digest(text)]),
  );

/** Of what a conversation holds, our part, without the app notes. */
export const heldInstructionsIn = (held: Digests | undefined): ReadonlyArray<[string, string]> =>
  [...(held ?? [])].filter(([key]) => key.startsWith(KEY));

/**
 * What a fork starts with of the instructions, for its provider metadata: everything where it has the
 * whole conversation. A part of one can lack what a later turn was told.
 */
export const heldByFork = (
  fork: Pick<
    ProviderAdapterForkThreadInput,
    "providerTurnId" | "sourceProviderThread" | "sourceProviderTurns"
  >,
  held: Digests | undefined,
): { readonly claudeDeliveredAppContext?: Record<string, string> } => {
  const recorded =
    held ??
    new Map(
      Object.entries(fork.sourceProviderThread.nativeMetadata?.claudeDeliveredAppContext ?? {}),
    );
  const turns = (fork.sourceProviderTurns ?? []).filter(
    ({ providerThreadId }) => providerThreadId === fork.sourceProviderThread.id,
  );
  const boundary = turns.find(({ id }) => id === fork.providerTurnId);
  const whole =
    fork.providerTurnId === undefined ||
    (boundary !== undefined && turns.every(({ ordinal }) => ordinal <= boundary.ordinal));
  const sections = whole ? heldInstructionsIn(recorded) : [];
  return sections.length === 0 ? {} : { claudeDeliveredAppContext: Object.fromEntries(sections) };
};

/** Claude may have read these or not, so the next turn says again what holds then. */
export const unsureOf = (held: Digests | undefined, keys: ReadonlyArray<string>): Digests =>
  new Map([...(held ?? []), ...keys.map((key) => [key, ""] as const)]);

/** It runs only when it opens a plain-text prompt, so it goes alone. */
const isSlashCommand = ({ client_composed, message }: SDKUserMessage): boolean =>
  !client_composed &&
  typeof message.content === "string" &&
  SLASH_COMMAND_PATTERN.test(message.content);

/** The message with every section the conversation does not hold as it is now. */
export const withUnseenInstructions = <Message extends SDKUserMessage | null>(input: {
  readonly message: Message;
  /** Set where the turn only goes on, so its message is not a person's. */
  readonly resume: boolean;
  readonly instructions: Instructions;
  readonly held: Digests | undefined;
  /** What the process of a conversation that starts now has in its system prompt. */
  readonly inPrompt: Instructions;
}): {
  readonly message: Message;
  /** The keys of the sections it carries. */
  readonly sent: ReadonlyArray<string>;
  /** What the conversation holds of the sections once Claude read the message. */
  readonly held: ReadonlyArray<[string, string]>;
} => {
  const { message } = input;
  const seen = new Map([...heldInstructions(input.inPrompt), ...heldInstructionsIn(input.held)]);
  const now = heldInstructions(input.instructions);
  const unseen = [...now].flatMap(([key, value]) => (seen.get(key) === value ? [] : [key]));
  const sent = message === null || input.resume || isSlashCommand(message) ? [] : unseen;
  // One that is gone is news again when it comes back, also with the same text.
  const held = [...new Set([...seen.keys(), ...now.keys()])].map((key): [string, string] => [
    key,
    unseen.includes(key) && !sent.includes(key) ? "" : (now.get(key) ?? ""),
  ]);
  if (message === null || sent.length === 0) return { message, sent, held };
  const texts = [...productInstructionsByKey(input.instructions)]
    .filter(([key]) => sent.includes(KEY + key))
    .map(([, text]) => text);
  const { content } = message.message;
  return {
    message: {
      ...message,
      message: {
        ...message.message,
        content: [
          { type: "text", text: texts.join("\n\n") },
          ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
        ],
      },
    },
    sent,
    held,
  };
};

/**
 * What a compaction drops: it builds the prompt again from the text the process started with, and
 * drops the messages that carried a later one.
 */
export const instructionsAfterCompaction = (inPrompt: Instructions, now: Instructions): string => {
  const before = productInstructionsByKey(inPrompt);
  return [...productInstructionsByKey(now)]
    .flatMap(([key, text]) => (before.get(key) === text ? [] : [text]))
    .join("\n\n");
};

/** For Claude's native subagents, which start from their task and not from the system prompt. */
export const nativeSubagentInstructions = (instructions: Instructions): string =>
  buildProductInstructions(subagentInstructions(instructions));
