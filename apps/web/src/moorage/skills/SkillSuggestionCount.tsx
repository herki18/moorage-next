import { part, plural, useGT } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { useWaitingSkillSuggestions } from "./data";

/** How many suggestions wait, beside "Skills" in a menu. It reads them only while that is open. */
export function SkillSuggestionCount() {
  const gt = useGT();
  const count = useWaitingSkillSuggestions().length;
  if (count === 0) return null;
  return (
    <Badge
      size="sm"
      variant="decision"
      role="img"
      aria-label={gt`${plural(
        { count },
        {
          one: part`${{ count }} suggestion waits`,
          other: part`${{ count }} suggestions wait`,
        },
      )}`}
    >
      {count}
    </Badge>
  );
}
