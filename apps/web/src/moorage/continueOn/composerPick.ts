import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useComposerDraftStore } from "../../composerDraftStore";

/** Lets the composer follow the thread's account again, in place of a pick made before. */
export function dropComposerPick(threadRef: ScopedThreadRef) {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(threadRef);
  const pick = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  if (pick) store.releaseModelSelection(threadRef, pick);
}
