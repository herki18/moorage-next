import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BUILD_LOG_TAIL_BYTES,
  BuildsControlError,
  type BuildItem,
  type BuildLogChunk,
  type BuildQueueMode,
  type BuildsPageEvent,
  type BuildsPageSnapshot,
  type BuildsSummary,
} from "@t3tools/contracts/builds";
import type { TurnsCounts } from "@t3tools/contracts/moorageTurns";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M } from "gt-i18n";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const MAX_BUILD_LOG_VIEW_BYTES = BUILD_LOG_TAIL_BYTES;
const BYTES_PER_GIB = 1024 * 1024 * 1024;
const BYTES_PER_MIB = 1024 * 1024;
const MAX_LOG_BLOCK_LINES = 24;
const MAX_LOG_BLOCK_CHARS = 4096;

const isBuildsControlError = Schema.is(BuildsControlError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

export interface BuildLogChunkEntry {
  readonly id: number;
  readonly offset: number;
  readonly text: string;
  readonly byteLength: number;
}

export interface BuildLogView {
  readonly buildId: number;
  readonly chunks: ReadonlyArray<BuildLogChunkEntry>;
  readonly totalVisibleBytes: number;
  readonly totalBytes: number;
  readonly nextOffset: number;
  readonly truncated: boolean;
  readonly eof: boolean;
}

export function applyBuildsPageEvent(
  current: BuildsPageSnapshot | null,
  event: BuildsPageEvent,
): BuildsPageSnapshot {
  if (event.type === "snapshot") {
    return event;
  }
  const base: BuildsPageSnapshot = current ?? {
    type: "snapshot",
    state: "not-installed",
    mode: null,
    reason: null,
    changedAt: null,
    drainRemaining: 0,
    modeSaved: true,
    maxConcurrent: 0,
    memory: null,
    builds: [],
  };

  let builds = base.builds;
  if (
    (event.upsertedBuilds !== undefined && event.upsertedBuilds.length > 0) ||
    (event.removedBuildIds !== undefined && event.removedBuildIds.length > 0)
  ) {
    const byId = new Map<number, BuildItem>();
    for (const item of base.builds) {
      byId.set(item.id, item);
    }
    if (event.removedBuildIds !== undefined) {
      for (const removedId of event.removedBuildIds) {
        byId.delete(removedId);
      }
    }
    if (event.upsertedBuilds !== undefined) {
      for (const item of event.upsertedBuilds) {
        byId.set(item.id, item);
      }
    }
    builds = [...byId.values()].sort((left, right) => left.id - right.id);
  }

  return {
    type: "snapshot",
    state: event.state ?? base.state,
    mode: event.mode !== undefined ? event.mode : base.mode,
    reason: event.reason !== undefined ? event.reason : base.reason,
    changedAt: event.changedAt !== undefined ? event.changedAt : base.changedAt,
    drainRemaining: event.drainRemaining ?? base.drainRemaining,
    modeSaved: event.modeSaved ?? base.modeSaved,
    maxConcurrent: event.maxConcurrent ?? base.maxConcurrent,
    memory: event.memory !== undefined ? event.memory : base.memory,
    builds,
  };
}

let nextChunkSeq = 1;

export function applyBuildLogChunk(
  current: BuildLogView | null,
  chunk: BuildLogChunk,
): BuildLogView {
  const base: BuildLogView =
    current !== null && current.buildId === chunk.buildId
      ? current
      : {
          buildId: chunk.buildId,
          chunks: [],
          totalVisibleBytes: 0,
          totalBytes: chunk.totalBytes,
          nextOffset: chunk.offset,
          truncated: chunk.offset > 0,
          eof: false,
        };

  if (chunk.nextOffset < base.nextOffset) {
    return base;
  }

  const byteLength = Math.max(0, chunk.nextOffset - chunk.offset);
  let chunks = base.chunks;
  let totalVisibleBytes = base.totalVisibleBytes;
  let truncated = base.truncated;

  if (chunk.text.length > 0) {
    const entry: BuildLogChunkEntry = {
      id: nextChunkSeq++,
      offset: chunk.offset,
      text: chunk.text,
      byteLength: byteLength > 0 ? byteLength : chunk.text.length,
    };
    const nextChunks = [...chunks, entry];
    totalVisibleBytes += entry.byteLength;
    while (totalVisibleBytes > MAX_BUILD_LOG_VIEW_BYTES && nextChunks.length > 1) {
      const dropped = nextChunks.shift()!;
      totalVisibleBytes -= dropped.byteLength;
      truncated = true;
    }
    if (totalVisibleBytes > MAX_BUILD_LOG_VIEW_BYTES && nextChunks.length === 1) {
      const only = nextChunks[0]!;
      const keepChars = Math.min(only.text.length, MAX_BUILD_LOG_VIEW_BYTES);
      nextChunks[0] = {
        ...only,
        text: only.text.slice(only.text.length - keepChars),
        byteLength: MAX_BUILD_LOG_VIEW_BYTES,
      };
      totalVisibleBytes = MAX_BUILD_LOG_VIEW_BYTES;
      truncated = true;
    }
    chunks = nextChunks;
  }

  return {
    buildId: chunk.buildId,
    chunks,
    totalVisibleBytes,
    totalBytes: Math.max(base.totalBytes, chunk.totalBytes),
    nextOffset: Math.max(base.nextOffset, chunk.nextOffset),
    truncated,
    eof: base.eof || chunk.eof,
  };
}

export interface BuildLogBlock {
  readonly key: string;
  readonly text: string;
}

const chunkPiecesCache = new WeakMap<
  BuildLogChunkEntry,
  { readonly pieces: ReadonlyArray<string>; readonly endsWithNewline: boolean }
>();

function splitTextIntoPieces(text: string): {
  readonly pieces: ReadonlyArray<string>;
  readonly endsWithNewline: boolean;
} {
  const endsWithNewline = text.endsWith("\n");
  const normalized = endsWithNewline ? text.slice(0, -1) : text;
  const lines = normalized.split("\n");
  const pieces: Array<string> = [];
  let batch: Array<string> = [];
  let batchChars = 0;

  const flush = () => {
    if (batch.length === 0) return;
    pieces.push(batch.join("\n"));
    batch = [];
    batchChars = 0;
  };

  for (const line of lines) {
    if (line.length > MAX_LOG_BLOCK_CHARS) {
      flush();
      for (let start = 0; start < line.length; start += MAX_LOG_BLOCK_CHARS) {
        pieces.push(line.slice(start, start + MAX_LOG_BLOCK_CHARS));
      }
      continue;
    }
    const added = batch.length === 0 ? line.length : line.length + 1;
    if (
      batch.length >= MAX_LOG_BLOCK_LINES ||
      (batch.length > 0 && batchChars + added > MAX_LOG_BLOCK_CHARS)
    ) {
      flush();
    }
    batch.push(line);
    batchChars += batch.length === 1 ? line.length : line.length + 1;
  }
  flush();
  return { pieces, endsWithNewline };
}

/**
 * Splits log chunks into bounded virtualizable blocks so mobile views never lay out megabytes as
 * one Text node while keeping cell keys stable as new chunks stream in.
 */
export function splitBuildLogBlocks(
  chunks: ReadonlyArray<BuildLogChunkEntry>,
): ReadonlyArray<BuildLogBlock> {
  const blocks: Array<BuildLogBlock> = [];
  let prevEndedWithNewline = true;

  for (const chunk of chunks) {
    if (chunk.text.length === 0) continue;
    let cached = chunkPiecesCache.get(chunk);
    if (cached === undefined) {
      cached = splitTextIntoPieces(chunk.text);
      chunkPiecesCache.set(chunk, cached);
    }

    let startIndex = 0;
    if (!prevEndedWithNewline && blocks.length > 0 && cached.pieces.length > 0) {
      const prev = blocks[blocks.length - 1]!;
      const firstPiece = cached.pieces[0]!;
      const firstNewline = firstPiece.indexOf("\n");
      const continuation = firstNewline >= 0 ? firstPiece.slice(0, firstNewline) : firstPiece;
      if (prev.text.length + continuation.length <= MAX_LOG_BLOCK_CHARS) {
        blocks[blocks.length - 1] = {
          key: prev.key,
          text: prev.text + continuation,
        };
        if (firstNewline >= 0) {
          blocks.push({
            key: `${chunk.id}:0`,
            text: firstPiece.slice(firstNewline + 1),
          });
        }
        startIndex = 1;
      }
    }

    for (let index = startIndex; index < cached.pieces.length; index += 1) {
      blocks.push({
        key: `${chunk.id}:${index}`,
        text: cached.pieces[index]!,
      });
    }
    prevEndedWithNewline = cached.endsWithNewline;
  }

  return blocks;
}

export function formatBuildsControlError(
  error: unknown,
  action: "stop" | "set-mode",
  resolve: M,
): string {
  if (isBuildsControlError(error)) {
    switch (error.reason) {
      case "not-installed":
        return resolve(msg("The build service is not installed on this computer."));
      case "not-running":
        return resolve(msg("The build service is not running on this computer."));
      case "unauthorized":
        return resolve(msg("You are not allowed to control builds on this computer."));
      case "closing":
        return resolve(msg("The build service is shutting down."));
      case "failed":
        break;
    }
  }
  if (isEnvironmentAuthorizationError(error)) {
    return resolve(msg("You are not allowed to control builds on this computer."));
  }
  if (isEnvironmentRpcUnavailableError(error)) {
    return resolve(msg("Could not reach this computer. Reconnect and try again."));
  }
  return action === "stop"
    ? resolve(msg("Could not stop the build. Try again."))
    : resolve(msg("Could not update the queue mode. Try again."));
}

export interface EnvironmentBuildsSummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
  readonly summary: BuildsSummary | null;
}

export interface AggregatedBuildsSummary {
  readonly environments: ReadonlyArray<EnvironmentBuildsSummary>;
  readonly anyInstalled: boolean;
  readonly showMark: boolean;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly anyPaused: boolean;
  readonly anyDraining: boolean;
  readonly anyOff: boolean;
  readonly activeMode: BuildQueueMode | null;
}

export const EMPTY_AGGREGATED_BUILDS_SUMMARY: AggregatedBuildsSummary = {
  environments: [],
  anyInstalled: false,
  showMark: false,
  runningCount: 0,
  waitingCount: 0,
  anyPaused: false,
  anyDraining: false,
  anyOff: false,
  activeMode: null,
};

export function createBuildsSummariesAtom<
  P extends {
    readonly entry: { readonly target: { readonly label: string } };
    readonly connection: { readonly phase: string };
  },
>(input: {
  readonly label: string;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, P>>;
  readonly summaryAtom: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<BuildsSummary, unknown>>;
  /** What takes turns with `turn`, which the older build queue knows nothing about. */
  readonly turnsAtom: (environmentId: EnvironmentId) => Atom.Atom<TurnsCounts | null>;
}): Atom.Atom<AggregatedBuildsSummary> {
  return Atom.make((get): AggregatedBuildsSummary => {
    const presentations = get(input.presentationsAtom);
    const environments: Array<EnvironmentBuildsSummary> = [];
    let anyInstalled = false;
    let showMark = false;
    let runningCount = 0;
    let waitingCount = 0;
    let anyPaused = false;
    let anyDraining = false;
    let anyOff = false;
    let activeMode: BuildQueueMode | null = null;

    for (const [environmentId, presentation] of presentations) {
      const isConnected = presentation.connection.phase === "connected";
      const summary = isConnected
        ? AsyncResult.getOrElse(get(input.summaryAtom({ environmentId, input: {} })), () => null)
        : null;

      const turns = get(input.turnsAtom(environmentId));
      if (turns?.status === "ok") {
        anyInstalled = true;
        runningCount += turns.running;
        waitingCount += turns.waiting;
        if (turns.waiting > 0) showMark = true;
      }

      environments.push({
        environmentId,
        label: presentation.entry.target.label,
        isConnected,
        summary,
      });

      if (summary === null) continue;
      if (summary.state !== "not-installed") {
        anyInstalled = true;
      }
      if (shouldShowBuildsMark(summary)) {
        showMark = true;
      }
      if (summary.state === "ok") {
        runningCount += summary.runningCount;
        waitingCount += summary.waitingCount;
        if (summary.mode === "paused") anyPaused = true;
        else if (summary.mode === "draining") anyDraining = true;
        else if (summary.mode === "off") anyOff = true;
        if (activeMode === null && summary.mode !== null) {
          activeMode = summary.mode;
        }
      }
    }

    return {
      environments,
      anyInstalled,
      showMark,
      runningCount,
      waitingCount,
      anyPaused,
      anyDraining,
      anyOff,
      activeMode,
    };
  }).pipe(Atom.withLabel(input.label));
}

function shouldShowBuildsMark(summary: BuildsSummary | null | undefined): boolean {
  if (summary === null || summary === undefined || summary.state !== "ok") {
    return false;
  }
  return (
    summary.waitingCount > 0 ||
    summary.mode === "paused" ||
    summary.mode === "draining" ||
    summary.mode === "off"
  );
}

export interface BuildProjectMatch {
  readonly projectName: string;
  readonly subpath: string | null;
}

const stripTrailingSlashes = (value: string): string =>
  value.length > 1 ? value.replace(/\/+$/, "") : value;

export function splitBuildProjectAndSubpath(
  cwd: string,
  knownProjects: ReadonlyArray<{ readonly cwd: string; readonly name: string }>,
): BuildProjectMatch {
  const normalizedCwd = stripTrailingSlashes(cwd);
  let best: { readonly cwd: string; readonly name: string } | undefined;
  for (const project of knownProjects) {
    const normalizedProject = stripTrailingSlashes(project.cwd);
    if (normalizedCwd === normalizedProject || normalizedCwd.startsWith(`${normalizedProject}/`)) {
      if (best === undefined || normalizedProject.length > stripTrailingSlashes(best.cwd).length) {
        best = project;
      }
    }
  }
  if (best !== undefined) {
    const base = stripTrailingSlashes(best.cwd);
    const subpath =
      normalizedCwd.length > base.length ? normalizedCwd.slice(base.length + 1) : null;
    return { projectName: best.name, subpath };
  }
  const parts = normalizedCwd.split("/").filter(Boolean);
  return {
    projectName: parts.at(-1) ?? normalizedCwd,
    subpath: null,
  };
}

export function formatBuildBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  const gib = safe / BYTES_PER_GIB;
  if (gib >= 0.1 || safe === 0) {
    return `${gib.toFixed(1)} GB`;
  }
  const mib = Math.max(1, Math.round(safe / BYTES_PER_MIB));
  return `${mib} MB`;
}

export function formatBuildDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function partitionBuilds(builds: ReadonlyArray<BuildItem>): {
  readonly building: ReadonlyArray<BuildItem>;
  readonly waiting: ReadonlyArray<BuildItem>;
  readonly finished: ReadonlyArray<BuildItem>;
} {
  const building: Array<BuildItem> = [];
  const waiting: Array<BuildItem> = [];
  const finished: Array<BuildItem> = [];
  for (const build of builds) {
    if (build.state === "building") building.push(build);
    else if (build.state === "waiting") waiting.push(build);
    else finished.push(build);
  }
  building.sort((a, b) => (a.startedAt ?? a.askedAt) - (b.startedAt ?? b.askedAt) || a.id - b.id);
  waiting.sort((a, b) => a.askedAt - b.askedAt || a.id - b.id);
  finished.sort((a, b) => (b.endedAt ?? b.askedAt) - (a.endedAt ?? a.askedAt) || b.id - a.id);
  return { building, waiting, finished };
}

/** Installed once, but not at work: `cargo` and `dotnet` start at once then. */
export const isOlderBuildQueueStopped = (page: BuildsPageSnapshot | null) =>
  page?.state === "not-running";

/** Whether the older build queue has anything to show. */
export const isOlderBuildQueueUsed = (
  page: BuildsPageSnapshot | null,
): page is BuildsPageSnapshot =>
  page?.state === "ok" && (page.builds.length > 0 || page.mode !== "running");

export function createBuildsEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  return {
    summary: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:builds:summary",
      tag: WS_METHODS.buildsSubscribeSummary,
      idleTtlMs: 0,
    }),
    page: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:builds:page",
      tag: WS_METHODS.buildsSubscribePage,
      idleTtlMs: 0,
      transform: (events) =>
        events.pipe(
          Stream.scan(() => null as BuildsPageSnapshot | null, applyBuildsPageEvent),
          Stream.filter((page): page is BuildsPageSnapshot => page !== null),
        ),
    }),
    log: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:builds:log",
      tag: WS_METHODS.buildsSubscribeLog,
      idleTtlMs: 0,
      completeWhen: (view: BuildLogView) => view.eof,
      completedTtlMs: 5 * 60_000,
      transform: (chunks) =>
        chunks.pipe(
          Stream.scan(() => null as BuildLogView | null, applyBuildLogChunk),
          Stream.filter((view): view is BuildLogView => view !== null),
        ),
    }),
    stopBuild: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:builds:stop",
      tag: WS_METHODS.buildsStopBuild,
    }),
    setQueueMode: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:builds:set-mode",
      tag: WS_METHODS.buildsSetQueueMode,
    }),
  };
}
