import * as Schema from "effect/Schema";

export const MAX_REQUEST_FRAME_BYTES = 1024 * 1024;
const MAX_OUTPUT_CHUNK_BYTES = 64 * 1024;
export const MAX_RESPONSE_FRAME_BYTES = 4 * 1024 * 1024;
const FRAME_HEADER_BYTES = 5;

export const FRAME_KIND = {
  RUN_REQUEST: 0x52, // 'R'
  SNAPSHOT_REQUEST: 0x53, // 'S'
  CONTROL_REQUEST: 0x43, // 'C'
  ACK: 0x61, // 'a'
  STDOUT: 0x6f, // 'o'
  STDERR: 0x65, // 'e'
  EXIT: 0x78, // 'x'
  BYPASS: 0x62, // 'b'
  SNAPSHOT: 0x73, // 's'
  CONTROL_REPLY: 0x63, // 'c'
  ERROR: 0x45, // 'E'
} as const;

export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND];

const BuildToolSchema = Schema.Literals(["cargo", "dotnet"]);
export type BuildTool = typeof BuildToolSchema.Type;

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

const QueueControlRequestSchema = Schema.Struct({
  key: Schema.optionalKey(Schema.String),
  mode: QueueModeSchema,
  reason: Schema.optionalKey(Schema.String),
});
export type QueueControlRequest = typeof QueueControlRequestSchema.Type;

const BuildRunRequestSchema = Schema.Struct({
  tool: BuildToolSchema,
  real: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
  args: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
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
  askedAt: Schema.Number,
  startedAt: Schema.optionalKey(Schema.Number),
  endedAt: Schema.Number,
  exitCode: Schema.Int,
  estimateBytes: Schema.optionalKey(Schema.Int),
  peakMemoryBytes: Schema.optionalKey(Schema.Int),
  logPath: Schema.NonEmptyString,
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
  freeForBuildsBytes: Schema.optionalKey(Schema.Int),
  builds: Schema.Array(BuildRecordSchema),
});
export type BuildServiceSnapshot = typeof BuildServiceSnapshotSchema.Type;

export const BuildRunRequestJson = Schema.fromJsonString(BuildRunRequestSchema);
export const BuildHistoryEntryJson = Schema.fromJsonString(BuildHistoryEntrySchema);
export const BuildServiceSnapshotJson = Schema.fromJsonString(BuildServiceSnapshotSchema);
export const QueueControlRequestJson = Schema.fromJsonString(QueueControlRequestSchema);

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

interface DecodedFrame {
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
