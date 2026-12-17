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
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { msg, Plural, T, useGT, useMessages, Var } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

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

function durationSince(iso: string | null, nowMs: number): string | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return formatCompactUpdateDuration(Math.max(0, nowMs - parsed));
}

export function ServerUpdateDrainSection({
  environmentId,
  allowed,
}: {
  readonly environmentId: EnvironmentId;
  readonly allowed: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(environmentId));
  const startDrain = useAtomCommand(serverEnvironment.startUpdateDrain, { reportFailure: false });
  const cancelDrain = useAtomCommand(serverEnvironment.cancelUpdateDrain, { reportFailure: false });
  const installNow = useAtomCommand(serverEnvironment.installUpdateNow, { reportFailure: false });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [busy, setBusy] = useState<"drain" | "cancel" | "install" | null>(null);
  const [stoppingRunId, setStoppingRunId] = useState<RunId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [finishedExpanded, setFinishedExpanded] = useState(false);

  const isActive = status !== null && (status.phase === "waiting" || status.phase === "draining");
  const nowMs = useUpdateClock(isActive);

  if (status === null || status.phase === "idle" || status.availableVersion === null) {
    return null;
  }

  const availableVersion = status.availableVersion;

  function openThread(threadId: ThreadId) {
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(environmentId),
        threadId: String(threadId),
      },
    });
  }

  async function handleStartDrain() {
    if (busy !== null) return;
    setBusy("drain");
    setError(null);
    const result = await startDrain({
      environmentId,
      input: { targetVersion: availableVersion },
    });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not start update drain.`,
      );
    }
  }

  async function handleCancelDrain() {
    if (busy !== null) return;
    setBusy("cancel");
    setError(null);
    const result = await cancelDrain({ environmentId, input: {} });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not cancel update drain.`,
      );
    }
  }

  async function handleInstallNow() {
    if (busy !== null) return;
    setBusy("install");
    setError(null);
    const result = await installNow({
      environmentId,
      input: { targetVersion: availableVersion },
    });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`Server update failed.`,
      );
    }
  }

  async function handleStopTurn(threadId: ThreadId, runId: RunId) {
    if (stoppingRunId !== null) return;
    setStoppingRunId(runId);
    setError(null);
    const result = await interruptTurn({ environmentId, input: { threadId, runId } });
    setStoppingRunId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`Could not stop turn.`,
      );
    }
  }

  if (status.phase === "installing") {
    return (
      <SettingsSection title={gt`Server update`}>
        <View className="p-4">
          <Text className="text-base text-foreground">
            <T>
              Installing <Var>{availableVersion}</Var>…
            </T>
          </Text>
        </View>
      </SettingsSection>
    );
  }

  if (status.phase === "draining" && status.drain !== null) {
    const progress = summarizeUpdateDrainProgress(status, nowMs);
    const runningCount = status.runningTurns.length + status.backgroundTasks.length;
    const finished = status.drain.finished;
    const visibleFinished = finishedExpanded ? finished : finished.slice(0, 1);
    const hiddenFinishedCount = Math.max(0, finished.length - visibleFinished.length);

    return (
      <SettingsSection title={gt`Server update`}>
        <View className="gap-3 p-4">
          <View className="gap-1">
            <Text className="font-t3-medium text-base text-foreground">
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
            </Text>
            <Text className="text-sm text-foreground-muted">
              <T>New messages wait and start by themselves on the new version</T>
            </Text>
          </View>

          {progress !== null ? (
            <View className="gap-1.5">
              <View className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
                <View
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${Math.round(progress.progressFraction * 100)}%` }}
                />
              </View>
              <Text className="text-xs text-foreground-muted">
                <T>
                  <Var>{progress.elapsedMinutes}</Var>m of <Var>{progress.limitMinutes}</Var>m limit
                  · <Var>{progress.doneCount}</Var> of <Var>{progress.totalCount}</Var> done ·
                  Installs anyway in <Var>{progress.remainingMinutes}</Var>m
                </T>
              </Text>
            </View>
          ) : null}

          {error ? (
            <Text selectable className="text-sm text-danger-foreground">
              {error}
            </Text>
          ) : null}

          {status.runningTurns.length > 0 ? (
            <View className="gap-2">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                <T>Still running</T>
              </Text>
              {status.runningTurns.map((turn) => {
                const elapsed = durationSince(turn.startedAt, nowMs);
                const isLongest = progress?.longestRunId === turn.runId;
                return (
                  <View
                    key={turn.runId}
                    className="flex-row items-center justify-between gap-2 rounded-xl border border-border p-3"
                  >
                    <View className="min-w-0 flex-1">
                      <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                        {turn.threadTitle || gt`Untitled thread`}
                        {isLongest ? ` · ${gt`longest`}` : ""}
                      </Text>
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {[turn.projectTitle, turn.model, elapsed].filter(Boolean).join(" · ")}
                      </Text>
                    </View>
                    <View className="flex-row gap-1.5">
                      <Button
                        label={gt({ context: "verb, opens a thread" })`Open`}
                        tone="secondary"
                        onPress={() => openThread(turn.threadId)}
                      />
                      <Button
                        label={gt({ context: "verb, stops a running turn" })`Stop`}
                        tone="secondary"
                        disabled={stoppingRunId === turn.runId}
                        onPress={() => void handleStopTurn(turn.threadId, turn.runId)}
                      />
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}

          {status.drain.waiting.length > 0 ? (
            <View className="gap-2">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                <T>Waiting for the update</T>
              </Text>
              {status.drain.waiting.map((item) => (
                <View
                  key={item.runId}
                  className="flex-row items-center justify-between gap-2 rounded-xl border border-border p-3"
                >
                  <View className="min-w-0 flex-1">
                    <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                      {item.threadTitle || gt`Untitled thread`}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {[item.projectTitle, messages(WAITING_KIND_LABELS[item.kind])]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  </View>
                  <Text className="text-xs text-foreground-muted">
                    <T>starts after update</T>
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {finished.length > 0 ? (
            <View className="gap-1.5">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                <T>Finished</T>
              </Text>
              {visibleFinished.map((item) => (
                <View key={item.runId} className="rounded-xl border border-border p-2.5 opacity-70">
                  <Text className="text-sm text-foreground" numberOfLines={1}>
                    {item.threadTitle || gt`Untitled thread`}
                  </Text>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {[item.projectTitle, item.model].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              ))}
              {finished.length > 1 ? (
                <Button
                  label={
                    finishedExpanded ? gt`Show less` : gt`+${{ count: hiddenFinishedCount }} more`
                  }
                  tone="secondary"
                  onPress={() => setFinishedExpanded((open) => !open)}
                />
              ) : null}
            </View>
          ) : null}
        </View>
        <SettingsActionRow
          icon="xmark.circle"
          label={gt`Cancel`}
          disabled={!allowed || busy !== null}
          loading={busy === "cancel"}
          onPress={() => void handleCancelDrain()}
        />
        <SettingsActionRow
          icon="arrow.up.circle"
          label={gt`Install now`}
          disabled={!allowed || busy !== null}
          loading={busy === "install"}
          onPress={() => void handleInstallNow()}
        />
      </SettingsSection>
    );
  }

  const waited = durationSince(status.waitingSince, nowMs);
  return (
    <SettingsSection title={gt`Server update`}>
      <View className="gap-3 p-4">
        <View className="gap-1">
          <Text className="font-t3-medium text-base text-foreground">
            <T>
              Update available · <Var>{availableVersion}</Var>
            </T>
          </Text>
          <Text className="text-sm text-foreground-muted">
            {[
              gt`Current ${{ version: status.currentVersion }}`,
              waited ? gt`waiting ${{ duration: waited }}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>

        {status.lastFailureReason ? (
          <Text selectable className="text-sm text-danger-foreground">
            <T>
              Last attempt failed: <Var>{status.lastFailureReason}</Var>
            </T>
          </Text>
        ) : null}

        {error && error !== status.lastFailureReason ? (
          <Text selectable className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}

        {status.runningTurns.length > 0 ? (
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt`Running turns (${{ count: status.runningTurns.length }})`}
            </Text>
            {status.runningTurns.map((turn) => {
              const elapsed = durationSince(turn.startedAt, nowMs);
              return (
                <View
                  key={turn.runId}
                  className="flex-row items-center justify-between gap-2 rounded-xl border border-border p-3"
                >
                  <View className="min-w-0 flex-1">
                    <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                      {turn.threadTitle || gt`Untitled thread`}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {[turn.projectTitle, turn.model, elapsed].filter(Boolean).join(" · ")}
                    </Text>
                  </View>
                  <Button
                    label={gt({ context: "verb, opens a thread" })`Open`}
                    tone="secondary"
                    onPress={() => openThread(turn.threadId)}
                  />
                </View>
              );
            })}
          </View>
        ) : null}

        {status.backgroundTasks.length > 0 ? (
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt`Background tasks (${{ count: status.backgroundTasks.length }})`}
            </Text>
            {status.backgroundTasks.map((task) => {
              const elapsed = durationSince(task.startedAt, nowMs);
              return (
                <View key={task.taskId} className="rounded-xl border border-border p-3">
                  <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                    {task.label || task.threadTitle || gt`Background task`}
                  </Text>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {[task.projectTitle, task.kind, elapsed].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}

        {status.nonBlockingWatches.length > 0 ? (
          <View className="gap-1.5 opacity-60">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              <T>Not blocking</T>
            </Text>
            {status.nonBlockingWatches.map((watch, index) => (
              <View
                key={`${watch.threadId}:${watch.prNumber ?? index}`}
                className="flex-row items-center justify-between gap-2 rounded-xl border border-border p-3"
              >
                <View className="min-w-0 flex-1">
                  <Text className="text-sm text-foreground" numberOfLines={1}>
                    {watch.prNumber !== undefined
                      ? `#${watch.prNumber}${watch.prTitle ? ` ${watch.prTitle}` : ""}`
                      : watch.threadTitle || gt`Pull request watch`}
                  </Text>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {[watch.projectTitle, watch.repository].filter(Boolean).join(" · ")}
                  </Text>
                </View>
                <Text className="text-xs text-foreground-muted">
                  <T>ignored</T>
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
      <SettingsActionRow
        icon="arrow.clockwise"
        label={gt`Finish work, then update`}
        disabled={!allowed || busy !== null}
        loading={busy === "drain"}
        onPress={() => void handleStartDrain()}
      />
      <SettingsActionRow
        icon="arrow.up.circle"
        label={gt`Update now`}
        disabled={!allowed || busy !== null}
        loading={busy === "install"}
        onPress={() => void handleInstallNow()}
      />
    </SettingsSection>
  );
}
