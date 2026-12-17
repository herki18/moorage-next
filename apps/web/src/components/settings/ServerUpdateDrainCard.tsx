import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  formatCompactUpdateDuration,
  summarizeUpdateDrainProgress,
} from "@t3tools/client-runtime/state/server";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  RunId,
  ServerUpdateDrainWaitingKind,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, Plural, T, useGT, useMessages, Var } from "gt-react";
import { CircleArrowUpIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { formatShortTimestamp } from "~/timestampFormat";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { canUpdateServer } from "../ServerUpdateAction";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

function useUpdateClock(active: boolean): number {
  const subscribe = (onChange: () => void) => {
    if (!active) return () => {};
    const timer = setInterval(onChange, 30_000);
    return () => clearInterval(timer);
  };
  return useSyncExternalStore(subscribe, () => Math.floor(Date.now() / 30_000) * 30_000);
}

const WAITING_KIND_LABELS: Record<ServerUpdateDrainWaitingKind, string> = {
  user_message: msg("your message"),
  steer_message: msg("steer message"),
  scheduled: msg("scheduled"),
  agent: msg("agent"),
};

function waitingKindLabel(kind: ServerUpdateDrainWaitingKind, resolve: MessageResolver): string {
  return resolve(WAITING_KIND_LABELS[kind]);
}

function durationSince(iso: string | null, nowMs: number): string | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return formatCompactUpdateDuration(Math.max(0, nowMs - parsed));
}

export function ServerUpdateDrainCard({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(environmentId));
  const canUpdate = useAtomValue(
    environmentSession.sessionStateAtom(environmentId),
    canUpdateServer,
  );
  const startDrain = useAtomCommand(serverEnvironment.startUpdateDrain, { reportFailure: false });
  const cancelDrain = useAtomCommand(serverEnvironment.cancelUpdateDrain, { reportFailure: false });
  const installNow = useAtomCommand(serverEnvironment.installUpdateNow, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [busyAction, setBusyAction] = useState<"drain" | "cancel" | "install" | null>(null);
  const [stoppingRunId, setStoppingRunId] = useState<RunId | null>(null);
  const [finishedExpanded, setFinishedExpanded] = useState(false);

  const isActive = status !== null && (status.phase === "waiting" || status.phase === "draining");
  const nowMs = useUpdateClock(isActive);

  if (status === null || status.phase === "idle" || status.availableVersion === null) {
    return null;
  }

  const availableVersion = status.availableVersion;

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };

  const handleStartDrain = async () => {
    if (busyAction !== null) return;
    setBusyAction("drain");
    const result = await startDrain({
      environmentId,
      input: { targetVersion: availableVersion },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not start update drain`,
        description: thrownErrorMessage(error, messages) ?? gt`Please try again.`,
      });
    }
  };

  const handleCancelDrain = async () => {
    if (busyAction !== null) return;
    setBusyAction("cancel");
    const result = await cancelDrain({ environmentId, input: {} });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not cancel update drain`,
        description: thrownErrorMessage(error, messages) ?? gt`Please try again.`,
      });
    }
  };

  const handleInstallNow = async () => {
    if (busyAction !== null) return;
    setBusyAction("install");
    const result = await installNow({
      environmentId,
      input: { targetVersion: availableVersion },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Server update failed`,
        description: thrownErrorMessage(error, messages) ?? gt`Please try again.`,
      });
    }
  };

  const handleStopTurn = async (threadId: ThreadId, runId: RunId) => {
    if (stoppingRunId !== null) return;
    setStoppingRunId(runId);
    const result = await interruptTurn({
      environmentId,
      input: { threadId, runId },
    });
    setStoppingRunId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not stop turn`,
        description: thrownErrorMessage(error, messages) ?? gt`Please try again.`,
      });
    }
  };

  if (status.phase === "installing") {
    return (
      <div className="px-3 py-3 sm:px-4">
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-sm">
          <Spinner size="sm" />
          <span className="font-medium text-foreground">
            <T>
              Installing <Var>{availableVersion}</Var>…
            </T>
          </span>
        </div>
      </div>
    );
  }

  if (status.phase === "draining" && status.drain !== null) {
    const progress = summarizeUpdateDrainProgress(status, nowMs);
    const runningCount = status.runningTurns.length + status.backgroundTasks.length;
    const finished = status.drain.finished;
    const visibleFinished = finishedExpanded ? finished : finished.slice(0, 1);
    const hiddenFinishedCount = Math.max(0, finished.length - visibleFinished.length);

    return (
      <div className="px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <CircleArrowUpIcon className="size-4 shrink-0 text-primary" />
                <h3 className="text-sm font-medium text-foreground">
                  <T>
                    Updating to <Var>{availableVersion}</Var> after{" "}
                    <Plural
                      n={runningCount}
                      one={
                        <>
                          <Var>{runningCount}</Var> turn finishes
                        </>
                      }
                    >
                      <Var>{runningCount}</Var> turns finish
                    </Plural>
                  </T>
                </h3>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                <T>New messages wait and start by themselves on the new version</T>
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={!canUpdate || busyAction !== null}
                onClick={() => void handleCancelDrain()}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="xs"
                variant="default"
                disabled={!canUpdate || busyAction !== null}
                onClick={() => void handleInstallNow()}
              >
                <T>Install now</T>
              </Button>
            </div>
          </div>

          {progress !== null ? (
            <div className="flex flex-col gap-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${Math.round(progress.progressFraction * 100)}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                <span>
                  <T>
                    <Var>{progress.elapsedMinutes}</Var>m of <Var>{progress.limitMinutes}</Var>m
                    limit · <Var>{progress.doneCount}</Var> of <Var>{progress.totalCount}</Var> done
                  </T>
                </span>
                <span>
                  <T>
                    Installs anyway in <Var>{progress.remainingMinutes}</Var>m
                  </T>
                </span>
              </div>
            </div>
          ) : null}

          {status.runningTurns.length > 0 || status.backgroundTasks.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Still running</T>
              </div>
              <div className="divide-y divide-border/60 rounded-md border border-border/60">
                {status.runningTurns.map((turn) => {
                  const elapsed = durationSince(turn.startedAt, nowMs);
                  const isLongest = progress?.longestRunId === turn.runId;
                  return (
                    <div
                      key={turn.runId}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {turn.threadTitle || gt`Untitled thread`}
                          </span>
                          {isLongest ? (
                            <Badge variant="secondary" size="sm">
                              <T>longest</T>
                            </Badge>
                          ) : null}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
                          {[turn.projectTitle, turn.model, elapsed].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button size="xs" variant="ghost" onClick={() => openThread(turn.threadId)}>
                          <T context="verb, opens a thread">Open</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={stoppingRunId === turn.runId}
                          onClick={() => void handleStopTurn(turn.threadId, turn.runId)}
                        >
                          <T context="verb, stops a running turn">Stop</T>
                        </Button>
                      </div>
                    </div>
                  );
                })}
                {status.backgroundTasks.map((task) => {
                  const elapsed = durationSince(task.startedAt, nowMs);
                  return (
                    <div
                      key={task.taskId}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-foreground">
                          {task.label || task.threadTitle || gt`Background task`}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
                          {[task.projectTitle, task.threadTitle, task.kind, elapsed]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>
                      <Button size="xs" variant="ghost" onClick={() => openThread(task.threadId)}>
                        <T context="verb, opens a thread">Open</T>
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {status.drain.waiting.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Waiting for the update</T>
              </div>
              <div className="divide-y divide-border/60 rounded-md border border-border/60">
                {status.drain.waiting.map((item) => (
                  <div
                    key={item.runId}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {item.threadTitle || gt`Untitled thread`}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {[item.projectTitle, waitingKindLabel(item.kind, messages)]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <Badge variant="outline" size="sm">
                      <T>starts after update</T>
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {finished.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Finished</T>
                </span>
                {finished.length > 1 ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setFinishedExpanded((open) => !open)}
                  >
                    {finishedExpanded ? gt`Show less` : gt`+${{ count: hiddenFinishedCount }} more`}
                  </Button>
                ) : null}
              </div>
              <div className="divide-y divide-border/60 rounded-md border border-border/60">
                {visibleFinished.map((item) => (
                  <div
                    key={item.runId}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 opacity-75"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {item.threadTitle || gt`Untitled thread`}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {[item.projectTitle, item.model].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {formatShortTimestamp(item.finishedAt, timestampFormat)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // phase === "waiting"
  const downloadedLabel = status.downloadedAt
    ? gt`downloaded ${{ time: formatShortTimestamp(status.downloadedAt, timestampFormat) }}`
    : null;
  const waitedDuration = durationSince(status.waitingSince, nowMs);
  const waitedLabel = waitedDuration ? gt`waiting ${{ duration: waitedDuration }}` : null;
  const sublineParts = [
    gt`Current ${{ version: status.currentVersion }}`,
    downloadedLabel,
    waitedLabel,
  ].filter((value): value is string => value !== null);

  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <CircleArrowUpIcon className="size-4 shrink-0 text-primary" />
              <h3 className="text-sm font-medium text-foreground">
                <T>
                  Update available · <Var>{availableVersion}</Var>
                </T>
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {sublineParts.join(" · ")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              disabled={!canUpdate || busyAction !== null}
              onClick={() => void handleInstallNow()}
            >
              <T>Update now</T>
            </Button>
            <Button
              size="xs"
              variant="default"
              disabled={!canUpdate || busyAction !== null}
              onClick={() => void handleStartDrain()}
            >
              <T>Finish work, then update</T>
            </Button>
          </div>
        </div>

        {status.lastFailureReason ? (
          <p className="text-xs text-destructive">
            <T>
              Last attempt failed: <Var>{status.lastFailureReason}</Var>
            </T>
          </p>
        ) : null}

        {status.runningTurns.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-medium text-muted-foreground">
              {gt`Running turns (${{ count: status.runningTurns.length }})`}
            </div>
            <div className="divide-y divide-border/60 rounded-md border border-border/60">
              {status.runningTurns.map((turn) => {
                const elapsed = durationSince(turn.startedAt, nowMs);
                return (
                  <div
                    key={turn.runId}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {turn.threadTitle || gt`Untitled thread`}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {[turn.projectTitle, turn.model].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {elapsed ? (
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {elapsed}
                        </span>
                      ) : null}
                      <Button size="xs" variant="ghost" onClick={() => openThread(turn.threadId)}>
                        <T context="verb, opens a thread">Open</T>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {status.backgroundTasks.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-medium text-muted-foreground">
              {gt`Background tasks (${{ count: status.backgroundTasks.length }})`}
            </div>
            <div className="divide-y divide-border/60 rounded-md border border-border/60">
              {status.backgroundTasks.map((task) => {
                const elapsed = durationSince(task.startedAt, nowMs);
                return (
                  <div
                    key={task.taskId}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {task.label || task.threadTitle || gt`Background task`}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {[task.projectTitle, task.threadTitle, task.kind]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {elapsed ? (
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {elapsed}
                        </span>
                      ) : null}
                      <Button size="xs" variant="ghost" onClick={() => openThread(task.threadId)}>
                        <T context="verb, opens a thread">Open</T>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {status.nonBlockingWatches.length > 0 ? (
          <div className="flex flex-col gap-1.5 opacity-65">
            <div className="text-xs font-medium text-muted-foreground">
              <T>Not blocking</T>
            </div>
            <div className="divide-y divide-border/60 rounded-md border border-border/60">
              {status.nonBlockingWatches.map((watch, index) => {
                const elapsed = durationSince(watch.startedAt, nowMs);
                const watchTitle =
                  watch.prNumber !== undefined
                    ? watch.prTitle
                      ? `#${watch.prNumber} ${watch.prTitle}`
                      : `#${watch.prNumber}`
                    : watch.threadTitle || gt`Pull request watch`;
                return (
                  <div
                    key={`${watch.threadId}:${watch.prNumber ?? index}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {watchTitle}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">
                        {[watch.projectTitle, watch.repository, watch.threadTitle]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {elapsed ? (
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {elapsed}
                        </span>
                      ) : null}
                      <Badge variant="outline" size="sm">
                        <T>ignored</T>
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {status.runningTurns.length === 0 && status.backgroundTasks.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt`${plural({ count: status.nonBlockingWatches.length }, { "=0": "Ready to install.", other: part`Ready to install once automatic updates run.` })}`}
          </p>
        ) : null}
      </div>
    </div>
  );
}
