import type {
  EnvironmentId,
  RunId,
  ServerUpdateStatus,
  ServerUpdateSummary,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";

export const AUTOMATIC_UPDATE_DRAIN_WAIT_OPTIONS = [null, 30, 60, 120, 240, 480] as const;
export const UPDATE_DRAIN_LIMIT_OPTIONS = [15, 30, 45, 60, 120] as const;

export interface WaitingServerUpdateSummary {
  readonly environmentId: EnvironmentId;
  readonly runningCount: number;
  readonly waitingEnvironmentCount: number;
}

export function hasWaitingOrDrainingUpdate(
  status: Pick<ServerUpdateSummary, "availableVersion" | "phase"> | null,
): boolean {
  if (status === null || status.availableVersion === null) return false;
  return status.phase === "waiting" || status.phase === "draining";
}

export function createWaitingServerUpdateAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly updateSummaryValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ServerUpdateSummary | null>;
}) {
  let previous: WaitingServerUpdateSummary | null = null;
  return Atom.make((get): WaitingServerUpdateSummary | null => {
    let firstEnvironmentId: EnvironmentId | null = null;
    let runningCount = 0;
    let waitingEnvironmentCount = 0;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const summary = get(input.updateSummaryValueAtom(environmentId));
      if (summary === null || !hasWaitingOrDrainingUpdate(summary)) continue;
      firstEnvironmentId ??= environmentId;
      runningCount += summary.runningCount;
      waitingEnvironmentCount += 1;
    }
    if (firstEnvironmentId === null) {
      previous = null;
      return null;
    }
    if (
      previous !== null &&
      previous.environmentId === firstEnvironmentId &&
      previous.runningCount === runningCount &&
      previous.waitingEnvironmentCount === waitingEnvironmentCount
    ) {
      return previous;
    }
    previous = {
      environmentId: firstEnvironmentId,
      runningCount,
      waitingEnvironmentCount,
    };
    return previous;
  }).pipe(Atom.withLabel("waiting-server-update"));
}

export function isThreadWaitingForUpdateDrain(
  summary: ServerUpdateSummary | null,
  threadId: ThreadId | null | undefined,
): boolean {
  if (summary === null || threadId == null || summary.phase !== "draining") {
    return false;
  }
  return summary.waitingThreadIds.includes(threadId);
}

export interface UpdateDrainProgressSummary {
  readonly elapsedMinutes: number;
  readonly limitMinutes: number;
  readonly remainingMinutes: number;
  readonly progressFraction: number;
  readonly doneCount: number;
  readonly totalCount: number;
  readonly runningCount: number;
  readonly longestRunId: RunId | null;
}

export function summarizeUpdateDrainProgress(
  status: ServerUpdateStatus,
  nowMs: number,
): UpdateDrainProgressSummary | null {
  const drain = status.drain;
  if (drain === null) return null;
  const startedMs = Date.parse(drain.startedAt);
  const deadlineMs = Date.parse(drain.deadlineAt);
  const limitMinutes = Math.max(1, drain.limitMinutes);
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
  const remainingMs = Number.isFinite(deadlineMs)
    ? Math.max(0, deadlineMs - nowMs)
    : Math.max(0, limitMinutes * 60_000 - elapsedMs);
  const elapsedMinutes = Math.min(limitMinutes, Math.floor(elapsedMs / 60_000));
  const remainingMinutes = Math.max(0, Math.ceil(remainingMs / 60_000));
  const totalLimitMs = Math.max(1, limitMinutes * 60_000);
  const progressFraction = Math.min(1, Math.max(0, elapsedMs / totalLimitMs));
  const runningCount = status.runningTurns.length + status.backgroundTasks.length;
  const doneCount = drain.finished.length;
  const totalCount = Math.max(drain.initialTotalCount, doneCount + runningCount);

  let longestRunId: RunId | null = null;
  let oldestStartMs = Number.POSITIVE_INFINITY;
  if (status.runningTurns.length > 1) {
    for (const turn of status.runningTurns) {
      const started = Date.parse(turn.startedAt);
      if (Number.isFinite(started) && started < oldestStartMs) {
        oldestStartMs = started;
        longestRunId = turn.runId;
      }
    }
  }

  return {
    elapsedMinutes,
    limitMinutes,
    remainingMinutes,
    progressFraction,
    doneCount,
    totalCount,
    runningCount,
    longestRunId,
  };
}

export function formatCompactUpdateDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalMinutes = Math.floor(clamped / 60_000);
  if (totalMinutes < 1) {
    const seconds = Math.max(1, Math.floor(clamped / 1_000));
    return `${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}
