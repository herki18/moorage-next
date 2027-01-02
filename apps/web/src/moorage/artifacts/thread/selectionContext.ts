import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { createContext } from "react";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";

/** What the thread this stands beside can do with words chosen here; null beside none. */
export const ThreadSelectionContext = createContext<{
  /** Puts a citation into the thread's message box. */
  readonly cite: (citation: AssistantCitation, anchor?: AssistantCitationSourceAnchor) => boolean;
  /** Undefined where the thread can have no side chat now. */
  readonly askInSideChat: ((citation: AssistantCitation) => boolean) | undefined;
} | null>(null);
