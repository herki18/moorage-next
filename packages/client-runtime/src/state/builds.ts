import {
  WS_METHODS,
  type BuildItem,
  type BuildLogChunk,
  type BuildsPageEvent,
  type BuildsPageSnapshot,
  type BuildsSummary,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import * as Stream from "effect/Stream";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export const MAX_BUILD_LOG_VIEW_BYTES = 2 * 1024 * 1024;
const BYTES_PER_GIB = 1024 * 1024 * 1024;
const BYTES_PER_MIB = 1024 * 1024;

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

export function shouldShowBuildsMark(summary: BuildsSummary | null | undefined): boolean {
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
