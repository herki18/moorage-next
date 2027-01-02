import { T } from "gt-react";
import { Rows3Icon } from "lucide-react";

import { Toggle } from "~/components/ui/toggle";

/** What a list's items stand under. Null is one list, as before. */
export type WorkGroup = "feature" | null;

/** Beside Sort and Filters: each item under the Feature it belongs to, or one list. */
export function WorkGroupToggle({
  group,
  onGroup,
  size = "default",
}: {
  readonly group: WorkGroup;
  readonly onGroup: (group: WorkGroup) => void;
  /** Small beside the list's other small controls. */
  readonly size?: "default" | "sm";
}) {
  return (
    <Toggle
      variant="outline"
      size={size}
      pressed={group === "feature"}
      onPressedChange={(pressed) => onGroup(pressed ? "feature" : null)}
    >
      <Rows3Icon aria-hidden className="size-4" />
      <span>
        <T>Group by Feature</T>
      </span>
    </Toggle>
  );
}
