/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useRouter } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  Maximize2Icon,
  PanelRightIcon,
  SquareIcon,
  Undo2Icon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import type { OpenMode } from "./openMode";

const MODES: Record<OpenMode, { readonly label: string; readonly icon: LucideIcon }> = {
  panel: { label: "Panel", icon: PanelRightIcon },
  modal: { label: "Window", icon: SquareIcon },
  full: { label: "Full size", icon: Maximize2Icon },
};

export function OpenAs({
  mode,
  onMode,
}: {
  readonly mode: OpenMode;
  readonly onMode: (mode: OpenMode) => void;
}) {
  const { label, icon: Icon } = MODES[mode];
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-sm" variant="ghost" />}
        aria-label={`Open as: ${label}`}
      >
        <Icon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup value={mode} onValueChange={(next) => onMode(next as OpenMode)}>
          <MenuGroupLabel>Open as</MenuGroupLabel>
          {(Object.keys(MODES) as OpenMode[]).map((entry) => {
            const { label: name, icon: EntryIcon } = MODES[entry];
            return (
              <MenuRadioItem key={entry} value={entry} closeOnClick>
                <span className="flex items-center gap-2">
                  <EntryIcon aria-hidden className="size-3.5" />
                  {name}
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/** Takes the focus the covered list had. A page opened by a link had none to take. */
export function BackButton({ onClick }: { readonly onClick: () => void }) {
  const router = useRouter();
  const [fromList] = useState(() => router.state.location.state.moorageItemDepth !== undefined);
  return (
    <Button
      autoFocus={fromList}
      size="icon-sm"
      variant="ghost"
      className="-ml-2"
      aria-label="Back to the list"
      onClick={onClick}
    >
      <ArrowLeftIcon />
    </Button>
  );
}

/** What was open before, when what is open was reached through it. */
export interface CameFrom {
  readonly name: string;
  readonly onBack: () => void;
}

/** The top line of what is open: where it belongs, its neighbours in the list, its size and the way out. */
export function PanelHeader({
  project,
  name,
  noun,
  position,
  onPrevious,
  onNext,
  mode,
  covers,
  cameFrom,
  onMode,
  onClose,
  actions,
}: {
  /** Empty for something that belongs to no Project. */
  readonly project: string;
  readonly name: string;
  /** What the buttons call it, such as "Next item". */
  readonly noun: string;
  /** Null where there is no list to walk. */
  readonly position: { readonly at: number; readonly of: number } | null;
  readonly onPrevious?: (() => void) | undefined;
  readonly onNext?: (() => void) | undefined;
  /** Null where there is no room for another size. */
  readonly mode: OpenMode | null;
  /** It stands in the place of the list, so its way out is back to it. */
  readonly covers: boolean;
  readonly cameFrom?: CameFrom | undefined;
  readonly onMode: (mode: OpenMode) => void;
  readonly onClose: () => void;
  /** What only this kind of thing has, before its size. */
  readonly actions?: ReactNode;
}) {
  // The way back takes the room these have on a phone.
  const roomy = cameFrom && "hidden @lg/item:inline";
  return (
    <div className="flex min-h-11 shrink-0 items-center gap-1 pr-2 pl-4 @lg/item:pl-5">
      {covers ? <BackButton onClick={onClose} /> : null}
      {cameFrom ? (
        <Button
          size="sm"
          variant="ghost"
          className={covers ? "shrink-0" : "-ml-2 shrink-0"}
          aria-label={`Back to ${cameFrom.name}`}
          onClick={cameFrom.onBack}
        >
          <Undo2Icon />
          {cameFrom.name}
        </Button>
      ) : null}
      <p className="flex min-w-0 flex-1 gap-1 text-xs text-muted-foreground">
        {project ? (
          <>
            <span className={cn("min-w-0 truncate", roomy)}>{project}</span>
            <span aria-hidden className={roomy}>
              ›
            </span>
          </>
        ) : null}
        <span className="shrink-0">{name}</span>
      </p>
      {position === null ? null : (
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Previous ${noun}`}
            disabled={!onPrevious}
            onClick={onPrevious}
          >
            <ArrowUpIcon />
          </Button>
          <span
            className={cn("text-xs whitespace-nowrap text-muted-foreground tabular-nums", roomy)}
          >
            {position.at} of {position.of}
          </span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Next ${noun}`}
            disabled={!onNext}
            onClick={onNext}
          >
            <ArrowDownIcon />
          </Button>
        </>
      )}
      {actions}
      {mode === null ? null : <OpenAs mode={mode} onMode={onMode} />}
      {covers ? null : (
        <Button size="icon-sm" variant="ghost" aria-label={`Close ${noun}`} onClick={onClose}>
          <XIcon />
        </Button>
      )}
    </div>
  );
}
