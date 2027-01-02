import { toServerClock } from "@t3tools/client-runtime/clock";
import { backupWarning } from "@t3tools/client-runtime/moorage-backups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useBackups } from "./backups";
import { useMainServerId } from "./store";

interface MarkProps {
  readonly environmentId: EnvironmentId;
  readonly className?: string;
}

/** A line of its own, so neither this nor what is wrong with the computer is cut off. */
export function MainServerMark(props: MarkProps) {
  return useMainServerId() === props.environmentId ? <Mark {...props} /> : null;
}

function Mark({ environmentId, className }: MarkProps) {
  const gt = useGT();
  const now = toServerClock(environmentId, Date.parse(`${useNowMinute()}:00Z`));
  const warning = backupWarning(useBackups(environmentId), now);
  return (
    <span
      className={cn(
        "block truncate font-medium text-foreground/80",
        warning !== null && "text-warning-foreground",
        className,
      )}
    >
      {/* On the map there is no room for both, and only the main server has backups. */}
      {warning ?? gt`Main server`}
    </span>
  );
}
