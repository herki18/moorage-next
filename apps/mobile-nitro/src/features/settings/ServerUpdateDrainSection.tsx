import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  formatCompactUpdateDuration,
  summarizeUpdateDrainProgress,
} from "@t3tools/client-runtime/state/server";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type RunId,
  type ServerUpdateDrainWaitingKind,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, TextBlock } from "./controls.tsx";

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

export function ServerUpdateDrainSection(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const m = useMessages();
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(props.environmentId));
  const canMaintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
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

  const openThread = (threadId: ThreadId) => {
    openAppLink({ kind: "thread", environmentId: props.environmentId, threadId });
  };

  const handleStartDrain = async () => {
    if (busy !== null) return;
    setBusy("drain");
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.startUpdateDrain, {
      environmentId: props.environmentId,
      input: { targetVersion: availableVersion },
    });
    setBusy(null);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, mNow) ?? failure.message)
          : mNow(msg("Could not start update drain.")),
      );
    }
  };

  const handleCancelDrain = async () => {
    if (busy !== null) return;
    setBusy("cancel");
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.cancelUpdateDrain, {
      environmentId: props.environmentId,
      input: {},
    });
    setBusy(null);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, mNow) ?? failure.message)
          : mNow(msg("Could not cancel update drain.")),
      );
    }
  };

  const handleInstallNow = async () => {
    if (busy !== null) return;
    setBusy("install");
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.installUpdateNow, {
      environmentId: props.environmentId,
      input: { targetVersion: availableVersion },
    });
    setBusy(null);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, mNow) ?? failure.message)
          : mNow(msg("Server update failed.")),
      );
    }
  };

  const handleStopTurn = async (threadId: ThreadId, runId: RunId) => {
    if (stoppingRunId !== null) return;
    setStoppingRunId(runId);
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
      environmentId: props.environmentId,
      input: { threadId, runId },
    });
    setStoppingRunId(null);
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, mNow) ?? failure.message)
          : mNow(msg("Could not stop turn.")),
      );
    }
  };

  if (status.phase === "installing") {
    return (
      <GroupedSection title={m(msg("Server update"))}>
        <TextBlock title={m(msg`Installing ${{ version: availableVersion }}…`)} lines={[]} />
      </GroupedSection>
    );
  }

  if (status.phase === "draining" && status.drain !== null) {
    const progress = summarizeUpdateDrainProgress(status, nowMs);
    const runningCount = status.runningTurns.length + status.backgroundTasks.length;
    const finished = status.drain.finished;
    const visibleFinished = finishedExpanded ? finished : finished.slice(0, 1);
    const hiddenFinishedCount = Math.max(0, finished.length - visibleFinished.length);

    return (
      <GroupedSection title={m(msg("Server update"))}>
        <TextBlock
          title={m(
            msg`Updating to ${{ version: availableVersion }} after ${plural({ count: runningCount }, { one: part`${{ count: runningCount }} turn finishes`, other: part`${{ count: runningCount }} turns finish` })}`,
          )}
          lines={[
            m(msg("New messages wait and start by themselves on the new version")),
            progress === null
              ? undefined
              : m(
                  msg`${{ elapsed: progress.elapsedMinutes }}m of ${{ limit: progress.limitMinutes }}m limit · ${{ done: progress.doneCount }} of ${{ total: progress.totalCount }} done · Installs anyway in ${{ remaining: progress.remainingMinutes }}m`,
                ),
          ]}
        />
        {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
        {status.runningTurns.map((turn) => {
          const elapsed = durationSince(turn.startedAt, nowMs);
          const isLongest = progress?.longestRunId === turn.runId;
          const subtitle = [
            turn.projectTitle,
            turn.model,
            elapsed,
            isLongest ? m(msg("longest")) : null,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <GroupedRow
              key={turn.runId}
              title={turn.threadTitle || m(msg("Untitled thread"))}
              {...(subtitle === "" ? {} : { subtitle })}
              accessory={
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <Pressable onPress={() => openThread(turn.threadId)} layout={{ padding: 6 }}>
                    <Text fontSize={14} color={theme.primaryText}>
                      {m(msg({ context: "verb, opens a thread" })`Open`)}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={
                      stoppingRunId === turn.runId
                        ? () => undefined
                        : () => void handleStopTurn(turn.threadId, turn.runId)
                    }
                    layout={{ padding: 6 }}
                  >
                    <Text fontSize={14} color={theme.danger}>
                      {m(msg({ context: "verb, stops a running turn" })`Stop`)}
                    </Text>
                  </Pressable>
                </View>
              }
            />
          );
        })}
        {status.drain.waiting.map((item) => {
          const subtitle = [
            item.projectTitle,
            m(WAITING_KIND_LABELS[item.kind]),
            m(msg("starts after update")),
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <GroupedRow
              key={item.runId}
              title={item.threadTitle || m(msg("Untitled thread"))}
              {...(subtitle === "" ? {} : { subtitle })}
            />
          );
        })}
        {visibleFinished.map((item) => (
          <GroupedRow
            key={item.runId}
            title={item.threadTitle || m(msg("Untitled thread"))}
            subtitle={[item.projectTitle, item.model, m(msg("Finished"))]
              .filter(Boolean)
              .join(" · ")}
          />
        ))}
        {finished.length > 1 ? (
          <ActionRow
            icon="chevron.down"
            title={
              finishedExpanded
                ? m(msg("Show less"))
                : m(msg`+${{ count: hiddenFinishedCount }} more`)
            }
            onPress={() => setFinishedExpanded((open) => !open)}
          />
        ) : null}
        <ActionRow
          icon="xmark.circle"
          title={m(msg("Cancel"))}
          busy={busy === "cancel"}
          disabled={!canMaintain || busy !== null}
          onPress={() => void handleCancelDrain()}
        />
        <ActionRow
          icon="arrow.up.circle"
          title={m(msg("Install now"))}
          busy={busy === "install"}
          disabled={!canMaintain || busy !== null}
          onPress={() => void handleInstallNow()}
        />
      </GroupedSection>
    );
  }

  const waited = durationSince(status.waitingSince, nowMs);
  return (
    <GroupedSection title={m(msg("Server update"))}>
      <TextBlock
        title={m(msg`Update available · ${{ version: availableVersion }}`)}
        lines={[
          [
            m(msg`Current ${{ version: status.currentVersion }}`),
            waited ? m(msg`waiting ${{ duration: waited }}`) : null,
          ]
            .filter(Boolean)
            .join(" · "),
        ]}
      />
      {status.lastFailureReason === null ? null : (
        <TextBlock
          lines={[m(msg`Last attempt failed: ${{ reason: status.lastFailureReason }}`)]}
          tone="danger"
        />
      )}
      {error === null || error === status.lastFailureReason ? null : (
        <TextBlock lines={[error]} tone="danger" />
      )}
      {status.runningTurns.map((turn) => {
        const elapsed = durationSince(turn.startedAt, nowMs);
        return (
          <GroupedRow
            key={turn.runId}
            title={turn.threadTitle || m(msg("Untitled thread"))}
            subtitle={[turn.projectTitle, turn.model, elapsed].filter(Boolean).join(" · ")}
            accessory={
              <Pressable onPress={() => openThread(turn.threadId)} layout={{ padding: 6 }}>
                <Text fontSize={14} color={theme.primaryText}>
                  {m(msg({ context: "verb, opens a thread" })`Open`)}
                </Text>
              </Pressable>
            }
          />
        );
      })}
      {status.backgroundTasks.map((task) => {
        const elapsed = durationSince(task.startedAt, nowMs);
        return (
          <GroupedRow
            key={task.taskId}
            title={task.label || task.threadTitle || m(msg("Background task"))}
            subtitle={[task.projectTitle, task.kind, elapsed].filter(Boolean).join(" · ")}
            accessory={
              <Pressable onPress={() => openThread(task.threadId)} layout={{ padding: 6 }}>
                <Text fontSize={14} color={theme.primaryText}>
                  {m(msg({ context: "verb, opens a thread" })`Open`)}
                </Text>
              </Pressable>
            }
          />
        );
      })}
      {status.nonBlockingWatches.map((watch, index) => (
        <GroupedRow
          key={`${watch.threadId}:${watch.prNumber ?? index}`}
          title={
            watch.prNumber !== undefined
              ? `#${watch.prNumber}${watch.prTitle ? ` ${watch.prTitle}` : ""}`
              : watch.threadTitle || m(msg("Pull request watch"))
          }
          subtitle={[watch.projectTitle, watch.repository, m(msg("ignored"))]
            .filter(Boolean)
            .join(" · ")}
        />
      ))}
      <ActionRow
        icon="clock.arrow.circlepath"
        title={m(msg("Finish work, then update"))}
        busy={busy === "drain"}
        disabled={!canMaintain || busy !== null}
        onPress={() => void handleStartDrain()}
      />
      <ActionRow
        icon="arrow.up.circle"
        title={m(msg("Update now"))}
        busy={busy === "install"}
        disabled={!canMaintain || busy !== null}
        onPress={() => void handleInstallNow()}
      />
    </GroupedSection>
  );
}
