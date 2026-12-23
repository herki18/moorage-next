import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  mostUrgentServerUpdate,
  serverUpdateLine,
  type ServerUpdateNotice,
} from "@t3tools/client-runtime/moorage-server-update";
import { useNavigate } from "@tanstack/react-router";
import { CircleArrowUpIcon } from "lucide-react";

import { SidebarMenuItem } from "~/components/ui/sidebar";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useMinuteMs } from "./useServerUpdateActions";

const updateSummariesAtom = environmentAtomList(
  "web-environment-update-summaries",
  serverEnvironment.updateSummaryValueAtom,
);

export function useServerUpdateNotice(): ServerUpdateNotice | null {
  const connected = useEnvironments()
    .environments.filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const summaries = useAtomValue(updateSummariesAtom(environmentIdsKey(connected)));
  return mostUrgentServerUpdate(
    connected.map((environmentId, index) => ({
      environmentId,
      summary: summaries[index] ?? null,
    })),
  );
}

export function SidebarServerUpdate({
  notice: { environmentId, summary },
}: {
  readonly notice: ServerUpdateNotice;
}) {
  const navigate = useNavigate();
  const label = serverUpdateLine(summary, toServerClock(environmentId, useMinuteMs()));
  if (label === null) return null;
  return (
    <SidebarMenuItem
      data-sidebar-update=""
      className="@container/sidebar-update ms-auto flex min-w-8 flex-1"
    >
      <div className="relative ml-auto flex h-8 w-8 shrink-0 items-center justify-end rounded-full bg-sidebar-control-surface text-sidebar-foreground @min-[5rem]/sidebar-update:w-full">
        <button
          type="button"
          aria-label={label}
          onClick={() =>
            void navigate({
              to: "/settings/maintenance",
              hash: "updates",
              search: { machine: environmentId },
            })
          }
          className="absolute inset-0 cursor-pointer rounded-full outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
        />
        <span className="pointer-events-none relative hidden min-w-0 flex-1 truncate pl-3 text-xs tabular-nums @min-[5rem]/sidebar-update:block">
          {label}
        </span>
        <span className="pointer-events-none relative grid size-8 shrink-0 place-items-center">
          <CircleArrowUpIcon className="size-4 text-primary" />
        </span>
      </div>
    </SidebarMenuItem>
  );
}
