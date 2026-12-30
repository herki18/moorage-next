/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerUpdateBlockerTurn,
  ServerUpdateDrainWaitingKind,
  ServerUpdateStatus,
  ServerUpdateSummary,
} from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./state/connections.ts";

export const UPDATE_DRAIN_WAIT_OPTIONS = [null, 30, 60, 120, 240, 480] as const;
export const UPDATE_DRAIN_LIMIT_OPTIONS = [5, 10, 15, 30, 60] as const;

export type ServerUpdateAction = "drain" | "cancel" | "install";

/** One line of the update view. Each client draws it its own way and offers what it carries. */
export interface ServerUpdateRow {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  /** Work an agent started: it belongs to the row above it. */
  readonly nested: boolean;
  readonly threadId: ThreadId;
  /** Interrupting this turn stops the row's work. */
  readonly stopRunId: RunId | null;
  /** Starts this thread's waiting messages now. */
  readonly canSendNow: boolean;
}

export interface ServerUpdateView {
  readonly title: string;
  readonly detail: string;
  readonly failure: string | null;
  readonly progress: { readonly fraction: number; readonly label: string } | null;
  readonly sections: ReadonlyArray<{
    readonly title: string;
    readonly rows: ReadonlyArray<ServerUpdateRow>;
    readonly more: string | null;
  }>;
  /** The first one is what the view recommends. */
  readonly actions: ReadonlyArray<{ readonly id: ServerUpdateAction; readonly label: string }>;
}

const WAITING_KIND: Record<ServerUpdateDrainWaitingKind, string> = {
  user_message: "Your message",
  steer_message: "Your message to the running turn",
  scheduled: "Scheduled run",
  agent: "Sent by an agent",
};

const FINISHED_SHOWN = 5;

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const joined = (parts: ReadonlyArray<string | null | undefined>) =>
  parts.filter((part) => part != null && part !== "").join(" · ");

function minutesText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}m`;
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

function elapsed(since: string | null, nowMs: number): string | null {
  const started = since === null ? Number.NaN : Date.parse(since);
  if (!Number.isFinite(started)) return null;
  const minutes = Math.floor(Math.max(0, nowMs - started) / 60_000);
  return minutes === 0 ? "under 1m" : minutesText(minutes);
}

function timeLeft(deadlineAt: string, nowMs: number): string {
  const minutes = Math.floor(Math.max(0, Date.parse(deadlineAt) - nowMs) / 60_000);
  return minutes === 0 ? "less than 1m" : minutesText(minutes);
}

/** Every turn under the one that started it, however deep, then what each left in the background. */
function runningRows(status: ServerUpdateStatus, nowMs: number): ReadonlyArray<ServerUpdateRow> {
  const stoppable = status.phase === "draining";
  const byThread = new Map(status.runningTurns.map((turn) => [turn.threadId, turn]));
  const rows: Array<ServerUpdateRow> = [];
  const listed = new Set<string>();
  const addTasks = (threadId: ThreadId, nested: boolean) => {
    for (const task of status.backgroundTasks) {
      if (task.threadId !== threadId || listed.has(task.taskId)) continue;
      listed.add(task.taskId);
      rows.push({
        key: task.taskId,
        title: task.label ?? (task.kind === "subagent" ? "Subagent" : "Background command"),
        detail: joined([
          nested ? null : task.threadTitle,
          nested ? null : task.projectTitle,
          "in the background",
          elapsed(task.startedAt, nowMs),
        ]),
        nested,
        threadId,
        stopRunId: stoppable ? task.runId : null,
        canSendNow: false,
      });
    }
  };
  const addTurn = (turn: ServerUpdateBlockerTurn, nested: boolean) => {
    if (listed.has(turn.runId)) return;
    listed.add(turn.runId);
    rows.push({
      key: turn.runId,
      title: turn.threadTitle || "Untitled thread",
      detail: joined([
        nested ? null : turn.projectTitle,
        turn.model,
        elapsed(turn.startedAt, nowMs),
      ]),
      nested,
      threadId: turn.threadId,
      stopRunId: stoppable ? turn.runId : null,
      canSendNow: false,
    });
    addTasks(turn.threadId, true);
    for (const child of status.runningTurns) {
      if (child.parentThreadId === turn.threadId) addTurn(child, true);
    }
  };
  for (const turn of status.runningTurns) {
    if (turn.parentThreadId === null || !byThread.has(turn.parentThreadId)) addTurn(turn, false);
  }
  for (const task of status.backgroundTasks) addTasks(task.threadId, false);
  return rows;
}

function waitingRows(status: ServerUpdateStatus): ReadonlyArray<ServerUpdateRow> {
  const offered = new Set<ThreadId>();
  return status.waiting.map((item) => {
    const canSendNow =
      status.phase === "draining" && item.sending === "held" && !offered.has(item.threadId);
    if (canSendNow) offered.add(item.threadId);
    return {
      key: item.runId,
      title: item.threadTitle || "Untitled thread",
      detail: joined([
        WAITING_KIND[item.kind],
        item.sending === "sent" ? "starts when the running turn ends" : null,
        item.projectTitle,
      ]),
      nested: false,
      threadId: item.threadId,
      stopRunId: null,
      canSendNow,
    };
  });
}

/** Whether the server has downloaded an update, so `describeServerUpdate` has something to say. */
export const hasServerUpdate = (
  status: ServerUpdateStatus | null,
): status is ServerUpdateStatus & { readonly availableVersion: string } =>
  status !== null && status.phase !== "idle" && status.availableVersion !== null;

/** What the update view says, for every client. Null while there is no update to speak of. */
export function describeServerUpdate(
  status: ServerUpdateStatus | null,
  nowMs: number,
  formatTime: (iso: string) => string,
): ServerUpdateView | null {
  if (!hasServerUpdate(status)) return null;
  const { drain, lastFailure, phase, availableVersion: version } = status;
  const running = runningRows(status, nowMs);
  const plain = { nested: false, stopRunId: null, canSendNow: false } as const;
  const sections = [
    {
      title: phase === "waiting" ? "Holds up the update" : "Still running",
      rows: running,
      more: null,
    },
    { title: "Starts after the update", rows: waitingRows(status), more: null },
    {
      title: "Finished",
      rows: (drain?.finished ?? [])
        .slice(-FINISHED_SHOWN)
        .reverse()
        .map((item) => ({
          ...plain,
          key: item.runId,
          title: item.threadTitle || "Untitled thread",
          detail: joined([item.projectTitle, item.model, formatTime(item.finishedAt)]),
          threadId: item.threadId,
        })),
      more:
        (drain?.finished.length ?? 0) > FINISHED_SHOWN
          ? `and ${drain!.finished.length - FINISHED_SHOWN} more`
          : null,
    },
    {
      title: "Does not hold up the update",
      rows:
        phase === "waiting"
          ? status.nonBlockingWatches.map((watch, index) => ({
              ...plain,
              key: `${watch.threadId}:${watch.prNumber ?? index}`,
              title:
                watch.prNumber === undefined
                  ? watch.threadTitle || "Pull request"
                  : joined([`#${watch.prNumber}`, watch.prTitle]),
              detail: joined(["Watched pull request", watch.repository]),
              threadId: watch.threadId,
            }))
          : [],
      more: null,
    },
  ].filter((section) => section.rows.length > 0);

  const failure =
    lastFailure === null ? null : `${lastFailure.version} was not installed: ${lastFailure.reason}`;
  if (phase === "installing") {
    return {
      title: `Installing ${version}`,
      detail: "New messages wait and start by themselves on the new version.",
      failure: null,
      progress: null,
      sections,
      actions: [],
    };
  }
  if (drain !== null) {
    const done = drain.finished.length;
    const total = Math.max(
      drain.initialTotalCount,
      done + status.runningTurns.length + status.backgroundTasks.length,
    );
    const started = Date.parse(drain.startedAt);
    const fraction = (nowMs - started) / (Date.parse(drain.deadlineAt) - started);
    return {
      title: `Finishing work, then updating to ${version}`,
      detail: "New messages wait and start by themselves on the new version.",
      failure,
      progress: {
        fraction: Math.min(1, Math.max(0, fraction)),
        label: `${done} of ${total} done · updates in ${timeLeft(drain.deadlineAt, nowMs)} at the latest`,
      },
      sections,
      actions: [
        { id: "cancel", label: "Cancel" },
        { id: "install", label: "Install now" },
      ],
    };
  }
  const waited = elapsed(status.waitingSince, nowMs);
  return {
    title: `Update available: ${version}`,
    detail: joined([
      `You have ${status.currentVersion}`,
      status.downloadedAt === null ? null : `downloaded ${formatTime(status.downloadedAt)}`,
      waited === null ? null : `waiting ${waited}`,
    ]),
    failure,
    progress: null,
    sections,
    actions:
      running.length === 0
        ? [{ id: "install", label: "Update now" }]
        : [
            { id: "drain", label: "Finish work, then update" },
            { id: "install", label: "Update now" },
          ],
  };
}

/** The short line in a sidebar or header. */
export function serverUpdateLine(summary: ServerUpdateSummary, nowMs: number): string | null {
  if (summary.availableVersion === null) return null;
  switch (summary.phase) {
    case "idle":
      return null;
    case "waiting":
      return summary.runningCount === 0
        ? "Update waiting"
        : `Update waiting · ${summary.runningCount} running`;
    case "draining":
      return summary.deadlineAt === null
        ? "Finishing work"
        : `Finishing work · ${timeLeft(summary.deadlineAt, nowMs)} left`;
    case "installing":
      return "Installing update";
  }
}

/** The notice above the composer of a thread whose message a drain or install holds. */
export function heldMessageNotice(
  summary: ServerUpdateSummary | null,
  threadId: ThreadId | null,
  nowMs: number,
): {
  readonly title: string;
  readonly detail: string;
  readonly draining: boolean;
  readonly canSendNow: boolean;
} | null {
  if (summary === null || threadId === null || !summary.waitingThreadIds.includes(threadId)) {
    return null;
  }
  if (summary.phase === "installing") {
    return {
      title: "Starts after the update",
      detail: "The server is installing it now.",
      draining: false,
      canSendNow: false,
    };
  }
  if (summary.phase !== "draining" || summary.deadlineAt === null) return null;
  return {
    title: `Starts after the update, in ${timeLeft(summary.deadlineAt, nowMs)} at most`,
    detail:
      summary.runningCount === 0
        ? "The server updates in a moment."
        : `The server first finishes ${counted(summary.runningCount, "running task", "running tasks")}.`,
    draining: true,
    canSendNow: summary.sendNowThreadIds.includes(threadId),
  };
}

export interface ServerUpdateNotice {
  readonly environmentId: EnvironmentId;
  readonly summary: ServerUpdateSummary;
}

const URGENCY = { idle: 0, waiting: 1, draining: 2, installing: 3 } as const;

/** The server whose update most needs showing when several have one. */
export function mostUrgentServerUpdate(
  servers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly summary: ServerUpdateSummary | null;
  }>,
): ServerUpdateNotice | null {
  let found: ServerUpdateNotice | null = null;
  for (const { environmentId, summary } of servers) {
    if (summary === null || summary.availableVersion === null) continue;
    if (URGENCY[summary.phase] > (found === null ? 0 : URGENCY[found.summary.phase])) {
      found = { environmentId, summary };
    }
  }
  return found;
}

export function createServerUpdateNoticeAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly updateSummaryValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ServerUpdateSummary | null>;
}) {
  let previous: ServerUpdateNotice | null = null;
  return Atom.make((get): ServerUpdateNotice | null => {
    const next = mostUrgentServerUpdate(
      [...enabledEnvironmentIds(get(input.catalogValueAtom))].map((environmentId) => ({
        environmentId,
        summary: get(input.updateSummaryValueAtom(environmentId)),
      })),
    );
    if (previous?.environmentId !== next?.environmentId || previous?.summary !== next?.summary) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("server-update-notice"));
}
