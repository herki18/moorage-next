import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { startsWithDelegateCommand } from "@t3tools/client-runtime/moorage-delegation";
import { DELEGATE_UNFINISHED } from "@t3tools/client-runtime/moorage-delegation-text";
import { mSource, getLocale, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

type ComposerSubmitEvent = { preventDefault: () => void };

type ComposerSubmissionInput = {
  prompt: string;
  providerInput?: string;
  submissionTarget: "provider-turn" | "pending-user-input";
  /** From `offersShortDelegate`. */
  shortDelegate?: boolean;
};

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = mSource,
  locale: string = getLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

/** Why a prompt can't be sent as it stands. */
export function getComposerPromptValidationMessage(
  prompt: string,
  resolve: MessageResolver = mSource,
  shortDelegate?: boolean,
): string | null {
  // Sent as it is, an agent would take the line for a command of its own.
  if (startsWithDelegateCommand(prompt, shortDelegate)) return resolve(DELEGATE_UNFINISHED);
  return getComposerPromptLengthValidationMessage(prompt, resolve);
}

export function getComposerSubmissionValidationMessage(
  options: ComposerSubmissionInput,
  resolve: MessageResolver = mSource,
): string | null {
  return options.submissionTarget === "provider-turn"
    ? getComposerPromptValidationMessage(
        options.providerInput ?? options.prompt,
        resolve,
        options.shortDelegate,
      )
    : null;
}

// Answering a question responds to the open request instead of starting a provider turn, so
// provider and turn-send state must not block it. Its own attachments and connection still do.
export function isComposerSubmissionBlocked(input: {
  submissionTarget: ComposerSubmissionInput["submissionTarget"];
  noProviderAvailable: boolean;
  sendDisabledReason: string | null;
  attachmentBlockReason: string | null;
  environmentUnavailable: boolean;
}): boolean {
  return input.submissionTarget === "pending-user-input"
    ? input.attachmentBlockReason !== null || input.environmentUnavailable
    : input.noProviderAvailable || input.sendDisabledReason !== null;
}

export function submitComposerDraft(
  options: ComposerSubmissionInput & {
    resolve?: MessageResolver;
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent) => boolean | void;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  const validationMessage = getComposerSubmissionValidationMessage(options, options.resolve);
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  if (options.onSend(options.event) === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}
