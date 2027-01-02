import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { useMainServerId } from "./store";

/** A line of its own, so neither this nor what is wrong with the computer is cut off. */
export function MainServerMark({
  environmentId,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly className?: string;
}) {
  const gt = useGT();
  return useMainServerId() === environmentId ? (
    <span className={cn("block truncate font-medium text-foreground/80", className)}>
      {gt`Main server`}
    </span>
  ) : null;
}
