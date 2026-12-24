import { ContextChip, ContextChipLabel } from "~/components/ContextChip";
import { SharedTooltipTrigger, useShowSharedTooltip } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { KIND_ICON, STATUS_LOOK } from "../shared/look";
import type { NamedWork } from "./namedWork";
import { useTouchHold } from "./useTouchHold";

/**
 * Its kind's icon in its status's colour and its name, as the sentence names it ("Bug 233"), so it
 * reads as a word; its title only when the link's text went on to give it. A pointer resting on it,
 * or a touch held on it, tells its status and title.
 */
export function WorkItemChip({
  item,
  onOpen,
  copy,
  titled = false,
  written,
}: {
  readonly item: NamedWork;
  readonly onOpen: () => void;
  readonly copy: string;
  readonly titled?: boolean;
  /** Shown for the item's name. */
  readonly written?: string | undefined;
}) {
  const Icon = KIND_ICON[item.kind];
  const { status } = item;
  const about = `${item.name} · ${status.label} · ${item.title}`;
  const showTooltip = useShowSharedTooltip();
  const touchHold = useTouchHold((chip) => showTooltip(chip, about));
  return (
    <SharedTooltipTrigger
      label={about}
      render={
        <ContextChip
          className={cn(
            "bg-foreground/6 px-1 [-webkit-touch-callout:none] hover:bg-foreground/10 active:select-none",
            // A flex box's text is copied with line breaks around it, so only a cut title gets one.
            !titled &&
              "inline whitespace-nowrap [&_svg]:mr-[0.2em] [&_svg]:inline-block [&_svg]:align-[-0.125em]",
          )}
          render={<button type="button" onClick={onOpen} />}
          aria-label={`${item.name}, ${status.label}: ${item.title}`}
          data-markdown-copy={copy}
          {...touchHold}
        >
          <Icon aria-hidden className={STATUS_LOOK[status.key].text} />
          {/* Chat text may break anywhere, so the name has to refuse it. */}
          <span className="shrink-0 whitespace-nowrap tabular-nums">{written ?? item.name}</span>
          {titled ? (
            <ContextChipLabel className="max-w-56 font-normal opacity-70">
              {item.title}
            </ContextChipLabel>
          ) : null}
        </ContextChip>
      }
    />
  );
}
