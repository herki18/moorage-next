import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { HammerIcon, MessageSquareIcon } from "lucide-react";
import { memo } from "react";

import { isSidebarUtilityPage } from "~/components/sidebar/mainAppLocation";
import { SidebarUtilityItem } from "~/components/sidebar/SidebarChrome";
import { useSidebarMobile } from "~/components/ui/sidebar";
import { useHiddenNavigationEntries } from "~/hooks/useHiddenNavigationEntries";
import { buildsSummariesAtom } from "~/state/builds";
import { useGoToThreads } from "../products/PageCrumb";

const BuildsButton = memo(function BuildsButton() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const current = useLocation({ select: ({ pathname }) => pathname.startsWith("/builds") });
  const builds = useAtomValue(buildsSummariesAtom);
  if (!builds.anyInstalled && !current) return null;

  const label =
    builds.runningCount > 0 && builds.waitingCount > 0
      ? gt`Builds · ${{ running: builds.runningCount }} running, ${{ waiting: builds.waitingCount }} waiting`
      : builds.runningCount > 0
        ? gt`Builds · ${{ running: builds.runningCount }} running`
        : builds.waitingCount > 0
          ? gt`Builds · ${{ waiting: builds.waitingCount }} waiting`
          : builds.anyPaused
            ? gt`Builds · paused`
            : builds.anyDraining
              ? gt`Builds · draining`
              : builds.anyOff
                ? gt`Builds · off`
                : gt`Builds`;

  return (
    <SidebarUtilityItem
      icon={
        <>
          <HammerIcon />
          {builds.showMark ? (
            <span
              aria-hidden
              className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
            />
          ) : null}
        </>
      }
      label={label}
      current={current}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({ to: "/builds" });
      }}
    />
  );
});

/** Builds in the sidebar's footer. Hidden, it asks no server about builds. */
export function BuildsItem() {
  const [hiddenEntries] = useHiddenNavigationEntries();
  return hiddenEntries.includes("builds") ? null : <BuildsButton />;
}

/** The way back to the threads, on the pages that have a left side of their own. */
export function ThreadsItem() {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const goToThreads = useGoToThreads();
  const shown = useLocation({ select: ({ pathname }) => isSidebarUtilityPage(pathname) });
  if (!shown) return null;
  return (
    <SidebarUtilityItem
      className="ms-auto"
      icon={<MessageSquareIcon />}
      label={gt`Threads`}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        goToThreads();
      }}
    />
  );
}
