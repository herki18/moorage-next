import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { createContext } from "react";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";

/** Puts a citation into the message box of the thread this stands beside; null beside none. */
export const CiteInThreadContext = createContext<
  ((citation: AssistantCitation, anchor?: AssistantCitationSourceAnchor) => boolean) | null
>(null);
