import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadWorkCountAtom } from "../products/store";

const NONE = Atom.make(0);
const keyOf = (thread: ScopedThreadRef) => `${thread.environmentId}\n${thread.threadId}`;

/** How many Work Items the thread holds; T3 Code's Linked items counts them with its own. */
export function useThreadWorkCount(thread: ScopedThreadRef | null): number {
  return useAtomValue(thread === null ? NONE : threadWorkCountAtom(keyOf(thread)));
}

export const threadWorkCount = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(threadWorkCountAtom(keyOf(thread)));
