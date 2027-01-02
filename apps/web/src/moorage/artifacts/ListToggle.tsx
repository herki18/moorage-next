/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PanelLeftIcon } from "lucide-react";
import type { Ref } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

/** The button at the top left that shows and hides the list of artifacts. */
export function ListToggle({
  shown,
  onToggle,
  ref,
}: {
  readonly shown: boolean;
  readonly onToggle: () => void;
  readonly ref?: Ref<HTMLButtonElement>;
}) {
  const label = shown ? "Hide the list" : "Show the list";
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          ref={ref}
          size="icon-sm"
          variant="ghost"
          className="-ml-2 shrink-0"
          aria-label={label}
          aria-expanded={shown}
          onClick={onToggle}
        />
      }
    >
      <PanelLeftIcon />
    </SharedTooltipTrigger>
  );
}
