import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  mostUrgentServerUpdate,
  serverUpdateLine,
} from "@t3tools/client-runtime/moorage-server-update";
import { useNavigate } from "@tanstack/react-router";
import { CircleArrowUpIcon } from "lucide-react";

import { useSidebar } from "~/components/ui/sidebar";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useMinuteMs } from "./useServerUpdateActions";

const updateSummariesAtom = environmentAtomList(
  "web-environment-update-summaries",
  serverEnvironment.updateSummaryValueAtom,
);

/** An update that waits, finishes work or installs, in words, with the way to its details. */
export function SidebarServerUpdate() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const nowMs = useMinuteMs();
  const connected = useEnvironments()
    .environments.filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const summaries = useAtomValue(updateSummariesAtom(environmentIdsKey(connected)));
  const notice = mostUrgentServerUpdate(
    connected.map((environmentId, index) => ({
      environmentId,
      summary: summaries[index] ?? null,
    })),
  );
  if (notice === null) return null;
  const { environmentId, summary } = notice;
  return (
    <button
      type="button"
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({
          to: "/settings/maintenance",
          hash: "updates",
          search: { machine: environmentId },
        });
      }}
      className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg bg-sidebar-control-surface px-2.5 text-start text-xs text-sidebar-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
    >
      <CircleArrowUpIcon className="size-4 shrink-0 text-primary" />
      <span className="min-w-0 truncate tabular-nums">
        {serverUpdateLine(summary, toServerClock(environmentId, nowMs))}
      </span>
    </button>
  );
}
