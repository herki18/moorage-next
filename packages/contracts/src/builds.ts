import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BUILD_LOG_TAIL_BYTES = 2 * 1024 * 1024;

export const BuildTool = Schema.Literals(["cargo", "dotnet"]);
export type BuildTool = typeof BuildTool.Type;

export const BuildItemState = Schema.Literals([
  "waiting",
  "building",
  "passed",
  "failed",
  "stopped",
]);
export type BuildItemState = typeof BuildItemState.Type;

export const BuildQueueMode = Schema.Literals(["running", "paused", "draining", "off"]);
export type BuildQueueMode = typeof BuildQueueMode.Type;

export const BuildServiceState = Schema.Literals(["not-installed", "not-running", "ok"]);
export type BuildServiceState = typeof BuildServiceState.Type;

export const BuildsSummary = Schema.Struct({
  state: BuildServiceState,
  mode: Schema.NullOr(BuildQueueMode),
  waitingCount: NonNegativeInt,
  runningCount: NonNegativeInt,
});
export type BuildsSummary = typeof BuildsSummary.Type;

export const BuildItem = Schema.Struct({
  id: Schema.Int,
  requester: TrimmedNonEmptyString,
  tool: BuildTool,
  cwd: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  state: BuildItemState,
  why: Schema.String,
  askedAt: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  endedAt: Schema.optionalKey(Schema.Number),
  exitCode: Schema.optionalKey(Schema.Int),
  estimateBytes: Schema.optionalKey(NonNegativeInt),
  currentMemoryBytes: Schema.optionalKey(NonNegativeInt),
  peakMemoryBytes: Schema.optionalKey(NonNegativeInt),
  logBytes: NonNegativeInt,
  callerCount: Schema.optionalKey(NonNegativeInt),
});
export type BuildItem = typeof BuildItem.Type;

export const BuildsMemoryInfo = Schema.Struct({
  totalBytes: Schema.optionalKey(NonNegativeInt),
  availableBytes: Schema.optionalKey(NonNegativeInt),
  freeForBuildsBytes: Schema.optionalKey(NonNegativeInt),
  keepFreeBytes: Schema.optionalKey(NonNegativeInt),
  buildsBytes: NonNegativeInt,
});
export type BuildsMemoryInfo = typeof BuildsMemoryInfo.Type;

export const BuildsPageSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  state: BuildServiceState,
  mode: Schema.NullOr(BuildQueueMode),
  reason: Schema.NullOr(Schema.String),
  changedAt: Schema.NullOr(Schema.Number),
  drainRemaining: NonNegativeInt,
  modeSaved: Schema.Boolean,
  maxConcurrent: NonNegativeInt,
  memory: Schema.NullOr(BuildsMemoryInfo),
  builds: Schema.Array(BuildItem),
});
export type BuildsPageSnapshot = typeof BuildsPageSnapshot.Type;

export const BuildsPageDelta = Schema.Struct({
  type: Schema.Literal("delta"),
  state: Schema.optionalKey(BuildServiceState),
  mode: Schema.optionalKey(Schema.NullOr(BuildQueueMode)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  changedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  drainRemaining: Schema.optionalKey(NonNegativeInt),
  modeSaved: Schema.optionalKey(Schema.Boolean),
  maxConcurrent: Schema.optionalKey(NonNegativeInt),
  memory: Schema.optionalKey(Schema.NullOr(BuildsMemoryInfo)),
  upsertedBuilds: Schema.optionalKey(Schema.Array(BuildItem)),
  removedBuildIds: Schema.optionalKey(Schema.Array(Schema.Int)),
});
export type BuildsPageDelta = typeof BuildsPageDelta.Type;

export const BuildsPageEvent = Schema.Union([BuildsPageSnapshot, BuildsPageDelta]);
export type BuildsPageEvent = typeof BuildsPageEvent.Type;

export const BuildsSubscribeLogInput = Schema.Struct({
  buildId: Schema.Int,
  fromOffset: Schema.optionalKey(NonNegativeInt),
});
export type BuildsSubscribeLogInput = typeof BuildsSubscribeLogInput.Type;

export const BuildLogChunk = Schema.Struct({
  buildId: Schema.Int,
  offset: NonNegativeInt,
  nextOffset: NonNegativeInt,
  totalBytes: NonNegativeInt,
  text: Schema.String,
  eof: Schema.Boolean,
});
export type BuildLogChunk = typeof BuildLogChunk.Type;

export const BuildsStopInput = Schema.Struct({
  buildId: Schema.Int,
});
export type BuildsStopInput = typeof BuildsStopInput.Type;

export const BuildsSetModeInput = Schema.Struct({
  mode: BuildQueueMode,
  reason: Schema.optionalKey(Schema.String),
});
export type BuildsSetModeInput = typeof BuildsSetModeInput.Type;

export class BuildsControlError extends Schema.TaggedError<BuildsControlError>()(
  "BuildsControlError",
  {
    reason: Schema.Literals(["not-installed", "not-running", "unauthorized", "closing", "failed"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-installed":
        return "The build service is not installed on this computer.";
      case "not-running":
        return "The build service is not running on this computer.";
      case "unauthorized":
        return "Could not authenticate with the local build service.";
      case "closing":
        return "The build service is shutting down.";
      case "failed":
        return "Failed to update the build queue.";
    }
  }
}

export class BuildsLogError extends Schema.TaggedError<BuildsLogError>()("BuildsLogError", {
  buildId: Schema.Int,
  reason: Schema.Literals(["not-installed", "not-running", "not-found", "failed"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-installed":
        return "The build service is not installed on this computer.";
      case "not-running":
        return "The build service is not running on this computer.";
      case "not-found":
        return `Build ${this.buildId} log is not available.`;
      case "failed":
        return `Failed to read log for build ${this.buildId}.`;
    }
  }
}
