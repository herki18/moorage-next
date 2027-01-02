import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import type { WorkRowView } from "../products/model";
import { readOpenMode } from "./openMode";
import { openOnPage } from "./pageItem";
import { moorageSurface } from "./surface";
import { itemKey, itemName } from "./workItem";

// Apart from MoorageSurfaceContent.tsx: every message that names an item needs this, also in T3
// Code's file viewers, and with that file's lazy panels in reach the app starts in many small files.
/**
 * Opens an item beside what shows it, in the place of the one that is open: on a page through its
 * address, in a thread as the panel's one item tab.
 */
export function openWorkItemBeside(threadRef: ScopedThreadRef, row: WorkRowView) {
  if (openOnPage(threadRef, row)) return;
  const store = useRightPanelStore.getState();
  const open = selectThreadRightPanelState(store.byThreadKey, threadRef).surfaces.find(
    (surface) => surface.kind === "moorage" && surface.view === "work-item",
  );
  store.openMoorage(threadRef, moorageSurface("work-item", itemKey(row), itemName(row)), open?.id);
  // "Full size" is T3 Code's maximized panel.
  if (open === undefined) store.setMaximized(threadRef, readOpenMode() === "full");
}
