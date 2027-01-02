import { useEffect, useEffectEvent, type ReactNode } from "react";

import { PreviewPanelShell } from "~/components/preview/PreviewPanelShell";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isEditableFocused } from "~/lib/editableFocus";
import { registerCommands } from "~/shortcuts/dispatcher";
import { useOpenMode } from "./openMode";

/** Where the page's open thing stands. It covers the list where there is no room for both. */
export function useItemPlace(openKey: string | null) {
  const remembered = useOpenMode();
  const narrow = useMediaQuery("max-lg");
  if (openKey === null) return null;
  return { mode: remembered, narrow, covers: narrow || remembered === "full" };
}

export type ItemPlace = NonNullable<ReturnType<typeof useItemPlace>>;

const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** A window over the page. */
export function PanelWindow({
  label,
  onClose,
  children,
}: {
  readonly label: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup aria-label={label} showCloseButton={false} className="h-[85vh] max-w-5xl">
        {children}
      </DialogPopup>
    </Dialog>
  );
}

const WORK_WIDTH = {
  storageKey: "moorage:products-panel-width",
  usual: (window: number) => window * 0.45,
};

/** What the page's address names, beside its list, over it, or in a window. */
export function PagePanel({
  place: { mode, narrow, covers },
  name,
  areaLabel,
  row,
  onClose,
  width = WORK_WIDTH,
  children,
}: {
  readonly place: ItemPlace;
  /** Null when what the address names is gone: that is no reason for a window. */
  readonly name: string | null;
  readonly areaLabel: string;
  /** Selects its row in the list, which gets the focus back. */
  readonly row: string;
  readonly onClose: () => void;
  /** Where its width is kept, and how wide it is before anyone changed it. */
  readonly width?: { readonly storageKey: string; readonly usual: (window: number) => number };
  readonly children: ReactNode;
}) {
  const inWindow = mode === "modal" && !narrow && name !== null;
  const escape = useEffectEvent((event: KeyboardEvent) => {
    // A dialog or menu closes itself first, and so does a window that holds the item.
    if (event.key !== "Escape" || event.defaultPrevented || inWindow) return false;
    if (isEditableFocused(event.target)) return false;
    if (event.target instanceof Element && event.target.closest(OVERLAY)) return false;
    event.preventDefault();
    onClose();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Escape works wherever the focus is, so the window's key dispatcher hears it
  useEffect(() => registerCommands({}, { onKeyDown: (event) => escape(event) }), []);

  if (inWindow)
    return (
      <PanelWindow label={name} onClose={onClose}>
        {children}
      </PanelWindow>
    );
  return (
    <PreviewPanelShell
      mode="inline"
      workspaceArea
      workspaceLabel={areaLabel}
      maximized={covers}
      widthStorageKey={width.storageKey}
      defaultWidth={
        typeof window === "undefined" ? 640 : Math.floor(width.usual(window.innerWidth))
      }
      restoreFocusOnUnmount={(origin) => origin ?? document.querySelector<HTMLElement>(row)}
    >
      {children}
    </PreviewPanelShell>
  );
}
