import { useSyncExternalStore } from "react";

import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import type { ArtifactAddress } from "./artifactFiles";

export interface SentArtifact extends ArtifactAddress {
  readonly title: string;
  /** Where in the message its chip goes; at the end without it. */
  readonly at?: number;
}

/** Words for the message, such as the comments on an artifact. */
export interface SentWords {
  readonly words: string;
}

/** What the reader answered in a page, which takes the place of what they answered in it before. */
export interface SentAnswers {
  readonly answers: string;
  readonly pageId: string;
  readonly title: string;
}

type Sent = SentArtifact | SentWords | SentAnswers;

// Artifacts and words for a thread's message, until its message box takes them.
const waiting = new Map<string, ReadonlyArray<Sent>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyArray<Sent> = [];

const tell = () => {
  for (const listener of listeners) listener();
};

export function sendArtifact(target: string, sent: Sent) {
  waiting.set(target, [...(waiting.get(target) ?? NONE), sent]);
  tell();
}

export function takeArtifacts(target: string) {
  const artifacts = waiting.get(target) ?? NONE;
  if (waiting.delete(target)) tell();
  return artifacts;
}

export function useWaitingArtifacts(target: string) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => waiting.get(target) ?? NONE,
  );
}

// The message boxes on screen that take text now.
const taking = new Set<string>();

/** Says that a message box takes text, until the returned function is called. */
export function takeAnswers(target: string) {
  taking.add(target);
  return () => void taking.delete(target);
}

/** Puts what the reader answered in a page into the thread's message box; false when none takes it. */
export function putPageAnswers(
  threadRef: ScopedThreadRef,
  pageId: string,
  title: string,
  answers: string,
) {
  const target = scopedThreadKey(threadRef);
  if (!taking.has(target)) return false;
  sendArtifact(target, { pageId, title, answers });
  return true;
}
