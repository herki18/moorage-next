/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { heldMessageNotice } from "@t3tools/client-runtime/moorage-server-update";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { CircleArrowUpIcon } from "lucide-react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { Button } from "~/components/ui/button";
import { serverEnvironment } from "~/state/server";
import { useMinuteMs, useServerUpdateActions } from "./useServerUpdateActions";

function HeldMessageActions({
  environmentId,
  threadId,
  draining,
  canSendNow,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draining: boolean;
  readonly canSendNow: boolean;
}) {
  const navigate = useNavigate();
  const { act, busy, canSend, canUpdate, sendNow } = useServerUpdateActions(environmentId);
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        onClick={() =>
          void navigate({
            to: "/settings/maintenance",
            hash: "updates",
            search: { machine: environmentId },
          })
        }
      >
        View
      </Button>
      {draining ? (
        <>
          <Button
            size="xs"
            variant="ghost"
            disabled={!canUpdate || busy !== null}
            onClick={() => act("cancel")}
          >
            Cancel update
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={!canUpdate || busy !== null}
            onClick={() => act("install")}
          >
            Install now
          </Button>
        </>
      ) : null}
      {canSendNow ? (
        <Button
          size="xs"
          variant="outline"
          disabled={!canSend || busy !== null}
          onClick={() => sendNow(threadId)}
        >
          Send now
        </Button>
      ) : null}
    </>
  );
}

/** Says why a sent message has not started, on the thread it waits in. */
export function useHeldMessageBanner(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ComposerBannerStackItem | null {
  const summary = useAtomValue(serverEnvironment.updateSummaryValueAtom(environmentId));
  const minute = useMinuteMs();
  if (environmentId === null || threadId === null) return null;
  const notice = heldMessageNotice(summary, threadId, toServerClock(environmentId, minute));
  if (notice === null) return null;
  return {
    id: `server-update-held:${environmentId}:${threadId}`,
    variant: "default",
    group: "environment",
    icon: <CircleArrowUpIcon />,
    title: notice.title,
    description: notice.detail,
    actions: (
      <HeldMessageActions
        environmentId={environmentId}
        threadId={threadId}
        draining={notice.draining}
        canSendNow={notice.canSendNow}
      />
    ),
  };
}
