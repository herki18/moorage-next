import { useSyncExternalStore } from "react";

const KEY = "moorage:artifact-list";
const listeners = new Set<() => void>();

const read = () => globalThis.localStorage?.getItem(KEY) !== "hidden";

export function setListShown(shown: boolean) {
  globalThis.localStorage?.setItem(KEY, shown ? "shown" : "hidden");
  for (const listener of listeners) listener();
}

/** Whether the list stands beside an open artifact, where there is room for both. */
export const useListShown = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    () => true,
  );
