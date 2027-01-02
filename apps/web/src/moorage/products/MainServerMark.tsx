import { toServerClock } from "@t3tools/client-runtime/clock";
import { backupWarning } from "@t3tools/client-runtime/moorage-backups";
import { mainServerLine } from "@t3tools/client-runtime/moorage-products";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";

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
  const m = useMessages();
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
      {warning === null ? gt`Main server` : mainServerLine(warning, true, m)}
    </span>
  );
}
