/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import type { PromptSuggestionSource } from "@t3tools/contracts/settings";

export const SUGGESTION_SOURCE_TITLE = "Who writes suggestions";

/** The choices of the `promptSuggestionSource` setting, in the words of every app. */
export const SUGGESTION_SOURCES: ReadonlyArray<{
  readonly source: PromptSuggestionSource;
  readonly label: string;
  readonly description: string;
}> = [
  {
    source: "auto",
    label: "Auto",
    description: "The provider, and a small model where nothing comes",
  },
  {
    source: "moorage",
    label: "Always a small model",
    description: "Takes far less of your plan in long threads",
  },
];
