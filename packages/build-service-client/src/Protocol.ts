import * as Schema from "effect/Schema";

export const MAX_REQUEST_FRAME_BYTES = 1024 * 1024;
const MAX_OUTPUT_CHUNK_BYTES = 64 * 1024;
export const MAX_LOG_READ_BYTES = 64 * 1024;
export const MAX_RESPONSE_FRAME_BYTES = 4 * 1024 * 1024;
const FRAME_HEADER_BYTES = 5;

export const FRAME_KIND = {
  RUN_REQUEST: 0x52, // 'R'
  SNAPSHOT_REQUEST: 0x53, // 'S'
  CONTROL_REQUEST: 0x43, // 'C'
  WATCH_REQUEST: 0x57, // 'W'
  LOG_READ_REQUEST: 0x4c, // 'L'
  OUTPUT_CLOSED: 0x50, // 'P', from a caller whose own output nobody reads any more
  ACK: 0x61, // 'a'
  STDOUT: 0x6f, // 'o'
  STDERR: 0x65, // 'e'
  EXIT: 0x78, // 'x'
  BYPASS: 0x62, // 'b'
  RETRY: 0x72, // 'r', the service restarts before this command began: connect again
  SNAPSHOT: 0x73, // 's'
  CONTROL_REPLY: 0x63, // 'c'
  LOG_READ_REPLY: 0x6c, // 'l'
  ERROR: 0x45, // 'E'
} as const;

export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND];

export const UNAUTHORIZED_CONTROL_ERROR = "Unauthorized control request.";

// Clients that read builds know only these two. Any other program is sent as "cargo": clients show
// `command`, and an unknown value here would make an older one reject the whole list.
const BuildToolSchema = Schema.Literals(["cargo", "dotnet"]);
export type BuildTool = typeof BuildToolSchema.Type;
export const toBuildTool = (program: string): BuildTool =>
  program === "dotnet" ? "dotnet" : "cargo";

const BuildStateSchema = Schema.Literals(["waiting", "building", "passed", "failed", "stopped"]);
export type BuildState = typeof BuildStateSchema.Type;

export const QueueModeSchema = Schema.Literals(["running", "paused", "draining", "off"]);
export type QueueMode = typeof QueueModeSchema.Type;

export const MAX_QUEUE_REASON_CHARS = 300;

export const normalizeQueueReason = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const singleLine = raw.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
  if (singleLine.length === 0) return undefined;
  const bounded = singleLine.slice(0, MAX_QUEUE_REASON_CHARS).trim();
  return bounded.length > 0 ? bounded : undefined;
};

const QueueSetModeControlRequestSchema = Schema.Struct({
  action: Schema.optionalKey(Schema.Literal("set-mode")),
  key: Schema.optionalKey(Schema.String),
  mode: QueueModeSchema,
  reason: Schema.optionalKey(Schema.String),
});

const QueueStopBuildControlRequestSchema = Schema.Struct({
  action: Schema.Literal("stop"),
  key: Schema.optionalKey(Schema.String),
  /** Instead of the key: whoever asked for a build may stop it. */
  requester: Schema.optionalKey(Schema.String),
  buildId: Schema.Int,
});

const QueueControlRequestSchema = Schema.Union([
  QueueSetModeControlRequestSchema,
  QueueStopBuildControlRequestSchema,
]);
export type QueueControlRequest = typeof QueueControlRequestSchema.Type;

const BuildLogReadRequestSchema = Schema.Struct({
  buildId: Schema.Int,
  offset: Schema.Int,
  maxBytes: Schema.Int,
});
export type BuildLogReadRequest = typeof BuildLogReadRequestSchema.Type;

const BuildLogReadReplySchema = Schema.Struct({
  buildId: Schema.Int,
  offset: Schema.Int,
  nextOffset: Schema.Int,
  totalBytes: Schema.Int,
  eof: Schema.Boolean,
  dataBase64: Schema.String,
});
export type BuildLogReadReply = typeof BuildLogReadReplySchema.Type;

const BuildRunRequestSchema = Schema.Struct({
  /** The program's name. A service from before 22 December 2026 takes only cargo and dotnet. */
  tool: Schema.NonEmptyString,
  real: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
  args: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
  /** The tightest memory limit the caller runs under. Older stand-ins don't send it. */
  memoryLimitBytes: Schema.optionalKey(Schema.Int),
  /** Reserved at least, whatever earlier runs used. */
  minimumEstimateBytes: Schema.optionalKey(Schema.Int),
  /** Reserved until a run was measured. */
  firstEstimateBytes: Schema.optionalKey(Schema.Int),
  /** How `launcher`, the stand-in itself, starts the command as if the caller had. */
  launch: Schema.optionalKey(
    Schema.Struct({
      launcher: Schema.NonEmptyString,
      umask: Schema.Int,
      openFiles: Schema.Int,
      /** The caller's own stdin, handed over through `socket`. */
      input: Schema.optionalKey(
        Schema.Struct({
          socket: Schema.NonEmptyString,
          /** From a pipe or a file, so meant for this command alone. */
          given: Schema.Boolean,
        }),
      ),
    }),
  ),
  /** Whether the caller understands RETRY. */
  reconnects: Schema.optionalKey(Schema.Boolean),
  /** From an earlier RETRY: when the command was first asked for, which is its place in the queue. */
  askedAt: Schema.optionalKey(Schema.Number),
  /** What people see in front of the command. */
  name: Schema.optionalKey(Schema.String),
  /** Whether a program other than cargo and dotnet, which always do, takes turns in its checkout. */
  lockFolder: Schema.optionalKey(Schema.Boolean),
});
export type BuildRunRequest = typeof BuildRunRequestSchema.Type;

const BuildRecordSchema = Schema.Struct({
  id: Schema.Int,
  requester: Schema.NonEmptyString,
  tool: BuildToolSchema,
  cwd: Schema.NonEmptyString,
  args: Schema.Array(Schema.String),
  command: Schema.NonEmptyString,
  state: BuildStateSchema,
  why: Schema.String,
  askedAt: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  endedAt: Schema.optionalKey(Schema.Number),
  exitCode: Schema.optionalKey(Schema.Int),
  estimateBytes: Schema.optionalKey(Schema.Int),
  currentMemoryBytes: Schema.optionalKey(Schema.Int),
  peakMemoryBytes: Schema.optionalKey(Schema.Int),
  logPath: Schema.NonEmptyString,
  logBytes: Schema.optionalKey(Schema.Int),
  callerCount: Schema.optionalKey(Schema.Int),
});
export type BuildRecord = typeof BuildRecordSchema.Type;

const BuildHistoryEntrySchema = Schema.Struct({
  id: Schema.Int,
  requester: Schema.NonEmptyString,
  tool: BuildToolSchema,
  cwd: Schema.NonEmptyString,
  args: Schema.Array(Schema.String),
  command: Schema.NonEmptyString,
  state: Schema.Literals(["passed", "failed", "stopped"]),
  why: Schema.optionalKey(Schema.String),
  askedAt: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  endedAt: Schema.Number,
  exitCode: Schema.Int,
  estimateBytes: Schema.optionalKey(Schema.Int),
  peakMemoryBytes: Schema.optionalKey(Schema.Int),
  logPath: Schema.NonEmptyString,
  logBytes: Schema.optionalKey(Schema.Int),
});
export type BuildHistoryEntry = typeof BuildHistoryEntrySchema.Type;

const BuildServiceSnapshotSchema = Schema.Struct({
  version: Schema.Literal(1),
  mode: QueueModeSchema,
  reason: Schema.optionalKey(Schema.String),
  changedAt: Schema.optionalKey(Schema.Number),
  drainRemaining: Schema.Int,
  modeSaved: Schema.Boolean,
  maxConcurrent: Schema.Int,
  totalMemoryBytes: Schema.optionalKey(Schema.Int),
  availableMemoryBytes: Schema.optionalKey(Schema.Int),
  keepFreeBytes: Schema.optionalKey(Schema.Int),
  freeForBuildsBytes: Schema.optionalKey(Schema.Int),
  builds: Schema.Array(BuildRecordSchema),
});
export type BuildServiceSnapshot = typeof BuildServiceSnapshotSchema.Type;

export const BuildRunRequestJson = Schema.fromJsonString(BuildRunRequestSchema);
export const BuildHistoryEntryJson = Schema.fromJsonString(BuildHistoryEntrySchema);
export const BuildServiceSnapshotJson = Schema.fromJsonString(BuildServiceSnapshotSchema);
export const QueueControlRequestJson = Schema.fromJsonString(QueueControlRequestSchema);
export const BuildLogReadRequestJson = Schema.fromJsonString(BuildLogReadRequestSchema);
export const BuildLogReadReplyJson = Schema.fromJsonString(BuildLogReadReplySchema);

export class FrameDecodeError extends Schema.TaggedError<FrameDecodeError>()("FrameDecodeError", {
  reason: Schema.Literals(["unknown-kind", "oversized", "truncated"]),
  kind: Schema.optionalKey(Schema.Int),
  length: Schema.optionalKey(Schema.Int),
  maxBytes: Schema.optionalKey(Schema.Int),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unknown-kind":
        return `Unknown IPC frame kind (${this.kind ?? 0}).`;
      case "oversized":
        return `IPC frame size ${this.length ?? 0} exceeds limit of ${this.maxBytes ?? 0} bytes.`;
      case "truncated":
        return "IPC frame ended before all bytes arrived.";
    }
  }
}

export interface DecodedFrame {
  readonly kind: FrameKind;
  readonly payload: Uint8Array;
}

export const encodeFrame = (kind: FrameKind, payload: Uint8Array | string): Buffer => {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  const head = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  head[0] = kind;
  head.writeUInt32LE(body.length, 1);
  return Buffer.concat([head, body]);
};

export const splitOutputChunks = (data: Uint8Array): ReadonlyArray<Uint8Array> => {
  if (data.length <= MAX_OUTPUT_CHUNK_BYTES) {
    return [data];
  }
  const chunks: Array<Uint8Array> = [];
  for (let offset = 0; offset < data.length; offset += MAX_OUTPUT_CHUNK_BYTES) {
    chunks.push(data.subarray(offset, offset + MAX_OUTPUT_CHUNK_BYTES));
  }
  return chunks;
};

type FrameFeedResult =
  | { readonly _tag: "incomplete" }
  | { readonly _tag: "frame"; readonly frame: DecodedFrame }
  | { readonly _tag: "error"; readonly error: FrameDecodeError };

interface SingleFrameReader {
  readonly push: (chunk: Uint8Array) => FrameFeedResult;
  readonly eof: () => FrameDecodeError;
}

export const makeSingleFrameReader = (options: {
  readonly allowedKinds: ReadonlySet<number>;
  readonly maxBytes: number;
}): SingleFrameReader => {
  const chunks: Array<Buffer> = [];
  let buffered = 0;
  let expectedKind: FrameKind | undefined;
  let expectedLength: number | undefined;
  let finished = false;

  const takeBytes = (count: number): Buffer => {
    const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, buffered);
    return merged.subarray(0, count);
  };

  return {
    push(chunk) {
      if (finished) {
        return { _tag: "incomplete" };
      }
      if (chunk.length > 0) {
        const buf = Buffer.from(chunk);
        chunks.push(buf);
        buffered += buf.length;
      }

      if (expectedLength === undefined) {
        if (buffered < FRAME_HEADER_BYTES) {
          return { _tag: "incomplete" };
        }
        const header = takeBytes(FRAME_HEADER_BYTES);
        const kind = header[0]!;
        const length = header.readUInt32LE(1);
        if (!options.allowedKinds.has(kind)) {
          finished = true;
          return {
            _tag: "error",
            error: new FrameDecodeError({ reason: "unknown-kind", kind }),
          };
        }
        if (length > options.maxBytes) {
          finished = true;
          return {
            _tag: "error",
            error: new FrameDecodeError({
              reason: "oversized",
              kind,
              length,
              maxBytes: options.maxBytes,
            }),
          };
        }
        expectedKind = kind as FrameKind;
        expectedLength = length;
      }

      const totalNeeded = FRAME_HEADER_BYTES + expectedLength;
      if (buffered < totalNeeded) {
        return { _tag: "incomplete" };
      }

      finished = true;
      const full = takeBytes(totalNeeded);
      const payload = full.subarray(FRAME_HEADER_BYTES, totalNeeded);
      return {
        _tag: "frame",
        frame: {
          kind: expectedKind!,
          payload,
        },
      };
    },
    eof() {
      finished = true;
      return new FrameDecodeError({ reason: "truncated" });
    },
  };
};

export type FrameStreamEvent =
  | { readonly _tag: "frame"; readonly frame: DecodedFrame }
  | { readonly _tag: "error"; readonly error: FrameDecodeError };

export interface MultiFrameReader {
  readonly push: (chunk: Uint8Array) => ReadonlyArray<FrameStreamEvent>;
  readonly eof: () => FrameDecodeError | undefined;
}

export const makeMultiFrameReader = (options: {
  readonly allowedKinds: ReadonlySet<number>;
  readonly maxBytes: number;
}): MultiFrameReader => {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let failed = false;

  return {
    push(chunk) {
      if (failed || chunk.length === 0) {
        return [];
      }
      buffer =
        buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, Buffer.from(chunk)]);
      const events: Array<FrameStreamEvent> = [];

      while (buffer.length >= FRAME_HEADER_BYTES) {
        const kind = buffer[0]!;
        const length = buffer.readUInt32LE(1);
        if (!options.allowedKinds.has(kind)) {
          failed = true;
          buffer = Buffer.alloc(0);
          events.push({
            _tag: "error",
            error: new FrameDecodeError({ reason: "unknown-kind", kind }),
          });
          return events;
        }
        if (length > options.maxBytes) {
          failed = true;
          buffer = Buffer.alloc(0);
          events.push({
            _tag: "error",
            error: new FrameDecodeError({
              reason: "oversized",
              kind,
              length,
              maxBytes: options.maxBytes,
            }),
          });
          return events;
        }
        const totalNeeded = FRAME_HEADER_BYTES + length;
        if (buffer.length < totalNeeded) {
          break;
        }
        const payload = Buffer.from(buffer.subarray(FRAME_HEADER_BYTES, totalNeeded));
        buffer = buffer.subarray(totalNeeded);
        events.push({
          _tag: "frame",
          frame: {
            kind: kind as FrameKind,
            payload,
          },
        });
      }

      return events;
    },
    eof() {
      if (failed || buffer.length === 0) {
        return undefined;
      }
      failed = true;
      buffer = Buffer.alloc(0);
      return new FrameDecodeError({ reason: "truncated" });
    },
  };
};
