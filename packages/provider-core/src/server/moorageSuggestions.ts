import {
  isCompactionCommandMessage,
  isDelegatedAppThread,
} from "@t3tools/contracts/orchestrationV2";

import type { ProviderAdapterTurnInput } from "./ProviderAdapter.ts";

/**
 * Whether a suggestion the agent already sent may show after `turn`, whoever started that turn.
 * `canSuggestPrompt` decides what may be asked for, so a thread nobody types in costs nothing. One
 * that arrives anyway is paid for, and after a helper's result or a pull request update the person
 * comes back to an answer like any other.
 */
export function mayOfferSentSuggestion({
  appThread,
  message,
}: Pick<ProviderAdapterTurnInput, "appThread" | "message">): boolean {
  return (
    !isDelegatedAppThread(appThread) &&
    !isCompactionCommandMessage({
      role: "user",
      text: message.text,
      attachments: message.attachments,
    })
  );
}
