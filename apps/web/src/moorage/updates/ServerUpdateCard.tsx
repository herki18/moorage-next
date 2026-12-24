/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  describeServerUpdate,
  type ServerUpdateRow,
} from "@t3tools/client-runtime/moorage-server-update";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { CircleArrowUpIcon, CornerDownRightIcon } from "lucide-react";

import { ServerUpdateErrorText } from "~/components/ServerUpdateAction";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatShortTimestamp } from "~/timestampFormat";
import { useMinuteMs, useServerUpdateActions } from "./useServerUpdateActions";

/** What holds a downloaded update, and the ways to go on. Nothing while there is no update. */
export function ServerUpdateCard({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(environmentId));
  const actions = useServerUpdateActions(environmentId);
  const view = describeServerUpdate(status, toServerClock(environmentId, useMinuteMs()), (iso) =>
    formatShortTimestamp(iso, timestampFormat),
  );
  if (view === null) return null;

  const row = (item: ServerUpdateRow) => {
    const { stopRunId, threadId } = item;
    return (
      <li key={item.key} className="flex flex-wrap items-center gap-2 px-3 py-2">
        {item.nested ? (
          <CornerDownRightIcon className="ms-1 size-3.5 shrink-0 text-muted-foreground" />
        ) : null}
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground">{item.title}</div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
            {item.detail}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {item.nested ? null : (
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Open ${item.title}`}
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams({ environmentId, threadId }),
                })
              }
            >
              Open
            </Button>
          )}
          {stopRunId === null ? null : (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Stop ${item.title}`}
              disabled={!actions.canSend || actions.busy !== null}
              onClick={() => actions.stop(threadId, stopRunId)}
            >
              Stop
            </Button>
          )}
          {item.canSendNow ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={`Send the message in ${item.title} now`}
              disabled={!actions.canSend || actions.busy !== null}
              onClick={() => actions.sendNow(threadId)}
            >
              Send now
            </Button>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="flex items-center gap-2 text-sm font-medium text-foreground">
              {view.actions.length === 0 ? (
                <Spinner size="sm" />
              ) : (
                <CircleArrowUpIcon className="size-4 shrink-0 text-primary" />
              )}
              {view.title}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">{view.detail}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {view.actions.map(({ id, label }, index) => (
              <Button
                key={id}
                size="xs"
                variant={index === 0 && id !== "cancel" ? "default" : "outline"}
                disabled={!actions.canUpdate || actions.busy !== null}
                onClick={() => actions.act(id)}
              >
                {actions.busy === id ? <Spinner size="sm" /> : null}
                {label}
              </Button>
            ))}
          </div>
        </div>
        {view.failure === null ? null : (
          <p className="text-xs text-destructive wrap-anywhere">
            <ServerUpdateErrorText message={view.failure} />
          </p>
        )}
        {view.progress === null ? null : (
          <div className="flex flex-col gap-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary"
                style={{ width: `${Math.round(view.progress.fraction * 100)}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground tabular-nums">{view.progress.label}</p>
          </div>
        )}
        {view.sections.map((section) => (
          <section key={section.title} className="flex flex-col gap-1.5">
            <h4 className="text-xs font-medium text-muted-foreground">
              {section.title} ({section.rows.length})
            </h4>
            <ul className="divide-y divide-border/60 rounded-md border border-border/60">
              {section.rows.map(row)}
            </ul>
            {section.more === null ? null : (
              <p className="text-xs text-muted-foreground">{section.more}</p>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
