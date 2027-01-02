import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";

export interface CitedWords {
  readonly text: string;
  /** Another for each click, so the same citation goes to its words again. */
  readonly click: number;
}

// What each thread's open artifact was opened for. Only the newest citation that was clicked counts.
const cited = new Map<string, CitedWords & { readonly number: number }>();
const listeners = new Set<() => void>();
let clicks = 0;

/** Marks these words in the artifact beside the thread; null takes the mark away. */
export function setCitedWords(
  threadRef: ScopedThreadRef,
  words: { readonly number: number; readonly text: string } | null,
) {
  const key = scopedThreadKey(threadRef);
  if (words !== null) cited.set(key, { ...words, click: ++clicks });
  else if (!cited.delete(key)) return;
  for (const listener of listeners) listener();
}

export function useCitedWords(threadRef: ScopedThreadRef, number: number): CitedWords | null {
  const words = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => cited.get(scopedThreadKey(threadRef)) ?? null,
  );
  return words?.number === number ? words : null;
}
