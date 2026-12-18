import * as NodeNet from "node:net";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  BuildLogReadReplyJson,
  BuildLogReadRequestJson,
  BuildServiceSnapshotJson,
  FRAME_KIND,
  MAX_LOG_READ_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  QueueControlRequestJson,
  UNAUTHORIZED_CONTROL_ERROR,
  encodeFrame,
  makeMultiFrameReader,
  makeSingleFrameReader,
  type BuildLogReadReply,
  type BuildServiceSnapshot,
  type QueueControlRequest,
  type QueueMode,
} from "./Protocol.ts";

const SNAPSHOT_RESPONSE_KINDS = new Set<number>([FRAME_KIND.SNAPSHOT, FRAME_KIND.ERROR]);
const CONTROL_RESPONSE_KINDS = new Set<number>([FRAME_KIND.CONTROL_REPLY, FRAME_KIND.ERROR]);
const LOG_READ_RESPONSE_KINDS = new Set<number>([FRAME_KIND.LOG_READ_REPLY, FRAME_KIND.ERROR]);

const decodeSnapshot = Schema.decodeUnknownEffect(BuildServiceSnapshotJson);
const encodeControlRequest = Schema.encodeEffect(QueueControlRequestJson);
const encodeLogReadRequest = Schema.encodeEffect(BuildLogReadRequestJson);
const decodeLogReadReply = Schema.decodeUnknownEffect(BuildLogReadReplyJson);

export class BuildServiceSnapshotError extends Schema.TaggedError<BuildServiceSnapshotError>()(
  "BuildServiceSnapshotError",
  {
    socketPath: Schema.String,
    reason: Schema.Literals(["connect", "protocol", "decode", "server-error"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read build service snapshot from ${this.socketPath} (${this.reason}).`;
  }
}

export class BuildServiceControlError extends Schema.TaggedError<BuildServiceControlError>()(
  "BuildServiceControlError",
  {
    socketPath: Schema.String,
    reason: Schema.Literals([
      "connect",
      "protocol",
      "decode",
      "unauthorized",
      "closing",
      "server-error",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "unauthorized") {
      return `Build service rejected the control key for ${this.socketPath}.`;
    }
    if (this.reason === "closing") {
      return `Build service at ${this.socketPath} is closing.`;
    }
    return `Failed to update build service queue at ${this.socketPath} (${this.reason}).`;
  }
}

export class BuildServiceLogReadError extends Schema.TaggedError<BuildServiceLogReadError>()(
  "BuildServiceLogReadError",
  {
    socketPath: Schema.String,
    buildId: Schema.Int,
    reason: Schema.Literals(["connect", "protocol", "decode", "not-found", "server-error"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read log for build ${this.buildId} from ${this.socketPath} (${this.reason}).`;
  }
}

export class BuildServiceWatchError extends Schema.TaggedError<BuildServiceWatchError>()(
  "BuildServiceWatchError",
  {
    socketPath: Schema.String,
    reason: Schema.Literals(["connect", "protocol", "decode", "server-error"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Build service watch stream failed for ${this.socketPath} (${this.reason}).`;
  }
}

export const readBuildServiceSnapshot = Effect.fn("BuildServiceClient.readSnapshot")(function* (
  socketPath: string,
): Effect.fn.Return<BuildServiceSnapshot, BuildServiceSnapshotError> {
  const framePayload = yield* Effect.callback<string, BuildServiceSnapshotError>((resume) => {
    let settled = false;
    const settle = (effect: Effect.Effect<string, BuildServiceSnapshotError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };

    const socket = NodeNet.createConnection(socketPath);
    const reader = makeSingleFrameReader({
      allowedKinds: SNAPSHOT_RESPONSE_KINDS,
      maxBytes: MAX_RESPONSE_FRAME_BYTES,
    });

    socket.once("error", (cause) => {
      settle(
        Effect.fail(
          new BuildServiceSnapshotError({
            socketPath,
            reason: "connect",
            cause,
          }),
        ),
      );
    });

    socket.once("connect", () => {
      socket.write(encodeFrame(FRAME_KIND.SNAPSHOT_REQUEST, ""));
    });

    socket.on("data", (chunk: Buffer) => {
      const result = reader.push(chunk);
      if (result._tag === "incomplete") return;
      socket.destroy();
      if (result._tag === "error") {
        settle(
          Effect.fail(
            new BuildServiceSnapshotError({
              socketPath,
              reason: "protocol",
              cause: result.error,
            }),
          ),
        );
        return;
      }
      const text = Buffer.from(result.frame.payload).toString("utf8");
      if (result.frame.kind === FRAME_KIND.ERROR) {
        settle(
          Effect.fail(
            new BuildServiceSnapshotError({
              socketPath,
              reason: "server-error",
            }),
          ),
        );
        return;
      }
      settle(Effect.succeed(text));
    });

    socket.once("end", () => {
      if (settled) return;
      const err = reader.eof();
      settle(
        Effect.fail(
          new BuildServiceSnapshotError({
            socketPath,
            reason: "protocol",
            cause: err,
          }),
        ),
      );
    });

    return Effect.sync(() => {
      socket.destroy();
    });
  });

  return yield* decodeSnapshot(framePayload).pipe(
    Effect.mapError(
      (cause) =>
        new BuildServiceSnapshotError({
          socketPath,
          reason: "decode",
          cause,
        }),
    ),
  );
});

const sendControlFrame = Effect.fn("BuildServiceClient.sendControlFrame")(function* (
  socketPath: string,
  request: QueueControlRequest,
): Effect.fn.Return<BuildServiceSnapshot, BuildServiceControlError> {
  const payload = yield* encodeControlRequest(request).pipe(
    Effect.mapError(
      (cause) =>
        new BuildServiceControlError({
          socketPath,
          reason: "protocol",
          cause,
        }),
    ),
  );

  const framePayload = yield* Effect.callback<string, BuildServiceControlError>((resume) => {
    let settled = false;
    const settle = (effect: Effect.Effect<string, BuildServiceControlError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };

    const socket = NodeNet.createConnection(socketPath);
    const reader = makeSingleFrameReader({
      allowedKinds: CONTROL_RESPONSE_KINDS,
      maxBytes: MAX_RESPONSE_FRAME_BYTES,
    });

    socket.once("error", (cause) => {
      settle(
        Effect.fail(
          new BuildServiceControlError({
            socketPath,
            reason: "connect",
            cause,
          }),
        ),
      );
    });

    socket.once("connect", () => {
      socket.write(encodeFrame(FRAME_KIND.CONTROL_REQUEST, payload));
    });

    socket.on("data", (chunk: Buffer) => {
      const result = reader.push(chunk);
      if (result._tag === "incomplete") return;
      socket.destroy();
      if (result._tag === "error") {
        settle(
          Effect.fail(
            new BuildServiceControlError({
              socketPath,
              reason: "protocol",
              cause: result.error,
            }),
          ),
        );
        return;
      }
      const text = Buffer.from(result.frame.payload).toString("utf8");
      if (result.frame.kind === FRAME_KIND.ERROR) {
        const trimmed = text.trim();
        const reason =
          trimmed === UNAUTHORIZED_CONTROL_ERROR
            ? "unauthorized"
            : trimmed.toLowerCase().includes("closing")
              ? "closing"
              : "server-error";
        settle(
          Effect.fail(
            new BuildServiceControlError({
              socketPath,
              reason,
            }),
          ),
        );
        return;
      }
      settle(Effect.succeed(text));
    });

    socket.once("end", () => {
      if (settled) return;
      const err = reader.eof();
      settle(
        Effect.fail(
          new BuildServiceControlError({
            socketPath,
            reason: "protocol",
            cause: err,
          }),
        ),
      );
    });

    return Effect.sync(() => {
      socket.destroy();
    });
  });

  return yield* decodeSnapshot(framePayload).pipe(
    Effect.mapError(
      (cause) =>
        new BuildServiceControlError({
          socketPath,
          reason: "decode",
          cause,
        }),
    ),
  );
});

export const sendBuildServiceControl = Effect.fn("BuildServiceClient.sendControl")(
  function* (input: {
    readonly socketPath: string;
    readonly key: string;
    readonly mode: QueueMode;
    readonly reason?: string | undefined;
  }): Effect.fn.Return<BuildServiceSnapshot, BuildServiceControlError> {
    return yield* sendControlFrame(input.socketPath, {
      key: input.key,
      mode: input.mode,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  },
);

export const sendBuildServiceStop = Effect.fn("BuildServiceClient.sendStop")(function* (input: {
  readonly socketPath: string;
  readonly key: string;
  readonly buildId: number;
}): Effect.fn.Return<BuildServiceSnapshot, BuildServiceControlError> {
  return yield* sendControlFrame(input.socketPath, {
    action: "stop",
    key: input.key,
    buildId: input.buildId,
  });
});

export const readBuildServiceLog = Effect.fn("BuildServiceClient.readLog")(function* (input: {
  readonly socketPath: string;
  readonly buildId: number;
  readonly offset: number;
  readonly maxBytes?: number | undefined;
}): Effect.fn.Return<BuildLogReadReply, BuildServiceLogReadError> {
  const maxBytes = Math.max(1, Math.min(input.maxBytes ?? MAX_LOG_READ_BYTES, MAX_LOG_READ_BYTES));
  const offset = Math.max(0, Math.floor(input.offset));
  const payload = yield* encodeLogReadRequest({
    buildId: input.buildId,
    offset,
    maxBytes,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new BuildServiceLogReadError({
          socketPath: input.socketPath,
          buildId: input.buildId,
          reason: "protocol",
          cause,
        }),
    ),
  );

  const framePayload = yield* Effect.callback<string, BuildServiceLogReadError>((resume) => {
    let settled = false;
    const settle = (effect: Effect.Effect<string, BuildServiceLogReadError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };

    const socket = NodeNet.createConnection(input.socketPath);
    const reader = makeSingleFrameReader({
      allowedKinds: LOG_READ_RESPONSE_KINDS,
      maxBytes: MAX_RESPONSE_FRAME_BYTES,
    });

    socket.once("error", (cause) => {
      settle(
        Effect.fail(
          new BuildServiceLogReadError({
            socketPath: input.socketPath,
            buildId: input.buildId,
            reason: "connect",
            cause,
          }),
        ),
      );
    });

    socket.once("connect", () => {
      socket.write(encodeFrame(FRAME_KIND.LOG_READ_REQUEST, payload));
    });

    socket.on("data", (chunk: Buffer) => {
      const result = reader.push(chunk);
      if (result._tag === "incomplete") return;
      socket.destroy();
      if (result._tag === "error") {
        settle(
          Effect.fail(
            new BuildServiceLogReadError({
              socketPath: input.socketPath,
              buildId: input.buildId,
              reason: "protocol",
              cause: result.error,
            }),
          ),
        );
        return;
      }
      const text = Buffer.from(result.frame.payload).toString("utf8");
      if (result.frame.kind === FRAME_KIND.ERROR) {
        settle(
          Effect.fail(
            new BuildServiceLogReadError({
              socketPath: input.socketPath,
              buildId: input.buildId,
              reason: text.toLowerCase().includes("not found") ? "not-found" : "server-error",
            }),
          ),
        );
        return;
      }
      settle(Effect.succeed(text));
    });

    socket.once("end", () => {
      if (settled) return;
      const err = reader.eof();
      settle(
        Effect.fail(
          new BuildServiceLogReadError({
            socketPath: input.socketPath,
            buildId: input.buildId,
            reason: "protocol",
            cause: err,
          }),
        ),
      );
    });

    return Effect.sync(() => {
      socket.destroy();
    });
  });

  return yield* decodeLogReadReply(framePayload).pipe(
    Effect.mapError(
      (cause) =>
        new BuildServiceLogReadError({
          socketPath: input.socketPath,
          buildId: input.buildId,
          reason: "decode",
          cause,
        }),
    ),
  );
});

export const watchBuildServiceSnapshots = (
  socketPath: string,
): Stream.Stream<BuildServiceSnapshot, BuildServiceWatchError> =>
  Stream.unwrap(
    Effect.acquireRelease(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<string, BuildServiceWatchError | Cause.Done>();
        const socket = NodeNet.createConnection(socketPath);
        const reader = makeMultiFrameReader({
          allowedKinds: SNAPSHOT_RESPONSE_KINDS,
          maxBytes: MAX_RESPONSE_FRAME_BYTES,
        });
        let ended = false;

        const finishWithError = (error: BuildServiceWatchError) => {
          if (ended) return;
          ended = true;
          socket.destroy();
          Queue.failCauseUnsafe(queue, Cause.fail(error));
        };

        const finishClean = () => {
          if (ended) return;
          ended = true;
          Queue.endUnsafe(queue);
        };

        socket.once("error", (cause) => {
          finishWithError(
            new BuildServiceWatchError({
              socketPath,
              reason: "connect",
              cause,
            }),
          );
        });

        socket.once("connect", () => {
          socket.write(encodeFrame(FRAME_KIND.WATCH_REQUEST, ""));
        });

        socket.on("data", (chunk: Buffer) => {
          if (ended) return;
          const events = reader.push(chunk);
          for (const event of events) {
            if (event._tag === "error") {
              finishWithError(
                new BuildServiceWatchError({
                  socketPath,
                  reason: "protocol",
                  cause: event.error,
                }),
              );
              return;
            }
            const text = Buffer.from(event.frame.payload).toString("utf8");
            if (event.frame.kind === FRAME_KIND.ERROR) {
              finishWithError(
                new BuildServiceWatchError({
                  socketPath,
                  reason: "server-error",
                }),
              );
              return;
            }
            Queue.offerUnsafe(queue, text);
          }
        });

        socket.once("end", () => {
          if (ended) return;
          const err = reader.eof();
          if (err !== undefined) {
            finishWithError(
              new BuildServiceWatchError({
                socketPath,
                reason: "protocol",
                cause: err,
              }),
            );
            return;
          }
          finishClean();
        });

        socket.once("close", () => {
          if (!ended) {
            finishClean();
          }
        });

        return { queue, socket };
      }),
      ({ queue, socket }) =>
        Effect.sync(() => {
          socket.destroy();
          Queue.endUnsafe(queue);
        }),
    ).pipe(
      Effect.map(({ queue }) =>
        Stream.fromQueue(queue).pipe(
          Stream.mapEffect((raw) =>
            decodeSnapshot(raw).pipe(
              Effect.mapError(
                (cause) =>
                  new BuildServiceWatchError({
                    socketPath,
                    reason: "decode",
                    cause,
                  }),
              ),
            ),
          ),
        ),
      ),
    ),
  );
