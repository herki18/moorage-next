// oxlint-disable effecttsgo/node-builtin-import -- Unix domain socket transport requires node:net and node:fs for socket permissions.
// oxlint-disable effecttsgo/global-timers -- Per-connection initial frame deadline runs in raw net.Socket event handlers.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildQueue from "./BuildQueue.ts";
import { constantTimeEqual, ensureControlKey, type ControlKeyError } from "./ControlKey.ts";
import {
  BuildRunRequestJson,
  BuildServiceSnapshotJson,
  FRAME_KIND,
  MAX_REQUEST_FRAME_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  QueueControlRequestJson,
  encodeFrame,
  makeSingleFrameReader,
  type BuildServiceSnapshot,
  type FrameKind,
  type QueueMode,
} from "./Protocol.ts";
import type { RuntimePaths } from "./RuntimePaths.ts";
import {
  acquireServiceLock,
  type BuildServiceAlreadyRunningError,
  type ServiceLockError,
  type UnsafeRuntimeDirectoryError,
} from "./ServiceLock.ts";

const REQUEST_FRAME_KINDS = new Set<number>([
  FRAME_KIND.RUN_REQUEST,
  FRAME_KIND.SNAPSHOT_REQUEST,
  FRAME_KIND.CONTROL_REQUEST,
]);
const SNAPSHOT_RESPONSE_KINDS = new Set<number>([FRAME_KIND.SNAPSHOT, FRAME_KIND.ERROR]);
const CONTROL_RESPONSE_KINDS = new Set<number>([FRAME_KIND.CONTROL_REPLY, FRAME_KIND.ERROR]);
const UNAUTHORIZED_CONTROL_ERROR = "Unauthorized control request.";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_CALLER_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_SHUTDOWN_DRAIN_MS = 2_000;

export class SocketServerListenError extends Schema.TaggedError<SocketServerListenError>()(
  "SocketServerListenError",
  {
    socketPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to bind build service socket at ${this.socketPath}.`;
  }
}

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
    reason: Schema.Literals(["connect", "protocol", "decode", "unauthorized", "server-error"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "unauthorized") {
      return `Build service rejected the control key for ${this.socketPath}.`;
    }
    return `Failed to update build service queue at ${this.socketPath} (${this.reason}).`;
  }
}

const decodeRunRequest = Schema.decodeUnknownEffect(BuildRunRequestJson);
const decodeControlRequest = Schema.decodeUnknownEffect(QueueControlRequestJson);
const encodeControlRequest = Schema.encodeEffect(QueueControlRequestJson);
const encodeSnapshot = Schema.encodeEffect(BuildServiceSnapshotJson);
const decodeSnapshot = Schema.decodeUnknownEffect(BuildServiceSnapshotJson);

interface CallerWriter {
  readonly caller: BuildQueue.BuildCaller;
  readonly isClosed: () => boolean;
  readonly isEnding: () => boolean;
}

const makeCallerWriter = (id: string, socket: NodeNet.Socket): CallerWriter => {
  const pending: Array<Buffer> = [];
  let pendingBytes = 0;
  let draining = false;
  let ending = false;
  let closed = false;

  const markClosed = () => {
    closed = true;
    pending.length = 0;
    pendingBytes = 0;
  };

  socket.once("close", markClosed);
  socket.once("error", markClosed);

  const flush = () => {
    if (closed || socket.destroyed) return;
    while (pending.length > 0) {
      const next = pending.shift()!;
      pendingBytes -= next.length;
      const ok = socket.write(next);
      if (!ok) {
        draining = true;
        socket.once("drain", () => {
          draining = false;
          flush();
        });
        return;
      }
    }
    if (ending && !socket.writableEnded) {
      socket.end();
    }
  };

  const enqueueFrame = (kind: FrameKind, payload: Uint8Array | string, endAfter: boolean) => {
    if (closed || socket.destroyed || socket.writableEnded) return;
    const framed = encodeFrame(kind, payload);
    if (endAfter) {
      ending = true;
    }
    if (draining || pending.length > 0) {
      if (pendingBytes + framed.length > MAX_CALLER_BUFFER_BYTES) {
        markClosed();
        socket.destroy();
        return;
      }
      pending.push(framed);
      pendingBytes += framed.length;
      return;
    }
    if (socket.writableLength + framed.length > MAX_CALLER_BUFFER_BYTES) {
      markClosed();
      socket.destroy();
      return;
    }
    const ok = socket.write(framed);
    if (!ok) {
      draining = true;
      socket.once("drain", () => {
        draining = false;
        flush();
      });
    } else if (ending) {
      socket.end();
    }
  };

  return {
    caller: {
      id,
      sendAck: (buildId) => {
        enqueueFrame(FRAME_KIND.ACK, String(buildId), false);
      },
      sendOutput: (stream, data) => {
        enqueueFrame(stream === "o" ? FRAME_KIND.STDOUT : FRAME_KIND.STDERR, data, false);
      },
      sendExit: (exitCode) => {
        enqueueFrame(FRAME_KIND.EXIT, String(exitCode), true);
      },
      sendBypass: (reason) => {
        enqueueFrame(FRAME_KIND.BYPASS, reason, true);
      },
      isClosed: () => closed || socket.destroyed,
    },
    isClosed: () => closed || socket.destroyed,
    isEnding: () => ending || socket.writableEnded,
  };
};

const sendProtocolErrorAndClose = (socket: NodeNet.Socket, message: string) => {
  if (socket.destroyed || socket.writableEnded) {
    socket.destroy();
    return;
  }
  socket.end(encodeFrame(FRAME_KIND.ERROR, message));
};

export interface RunningSocketServer {
  readonly socketPath: string;
}

export const startSocketServer = Effect.fn("SocketServer.start")(function* (
  paths: RuntimePaths,
  options?: {
    readonly requestTimeoutMs?: number | undefined;
  },
): Effect.fn.Return<
  RunningSocketServer,
  | BuildServiceAlreadyRunningError
  | UnsafeRuntimeDirectoryError
  | ServiceLockError
  | ControlKeyError
  | SocketServerListenError,
  | BuildQueue.BuildQueue
  | BuildIsolation.BuildIsolation
  | FileSystem.FileSystem
  | Path.Path
  | Scope.Scope
> {
  const queue = yield* BuildQueue.BuildQueue;
  const isolation = yield* BuildIsolation.BuildIsolation;
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  yield* acquireServiceLock({
    stateDir: paths.stateDir,
    socketDir: paths.socketDir,
    lockPath: paths.lockPath,
  });

  const controlKey = yield* ensureControlKey(paths.controlKeyPath);

  // Safe to stop leftover build scopes now that this instance holds the exclusive service lock.
  yield* isolation.cleanupLeftovers;

  // Safe to remove stale socket path because we hold the exclusive service lock.
  yield* Effect.sync(() => {
    try {
      NodeFS.unlinkSync(paths.socketPath);
    } catch {
      // No stale socket file present.
    }
  });

  const handlerFibers = yield* FiberSet.make<void, never>();
  const runHandler = yield* FiberSet.runtime(handlerFibers)<never>();

  const activeSockets = new Set<NodeNet.Socket>();
  const pendingRequestSockets = new Map<NodeNet.Socket, () => void>();
  const callerWriters = new Map<NodeNet.Socket, CallerWriter>();
  let accepting = true;
  let nextCallerSeq = 1;

  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, SocketServerListenError>((resume) => {
      const srv = NodeNet.createServer((socket) => {
        if (!accepting) {
          socket.destroy();
          return;
        }
        activeSockets.add(socket);
        socket.once("close", () => {
          activeSockets.delete(socket);
          pendingRequestSockets.delete(socket);
          callerWriters.delete(socket);
        });
        socket.on("error", () => {});

        const reader = makeSingleFrameReader({
          allowedKinds: REQUEST_FRAME_KINDS,
          maxBytes: MAX_REQUEST_FRAME_BYTES,
        });
        let handled = false;

        const timeout = setTimeout(() => {
          if (handled) return;
          handled = true;
          pendingRequestSockets.delete(socket);
          sendProtocolErrorAndClose(socket, "Request timed out before a complete frame arrived.");
        }, requestTimeoutMs);
        timeout.unref();

        const clearRequestTimeout = () => {
          clearTimeout(timeout);
          pendingRequestSockets.delete(socket);
        };
        pendingRequestSockets.set(socket, clearRequestTimeout);

        socket.once("end", () => {
          if (handled) return;
          handled = true;
          clearRequestTimeout();
          const err = reader.eof();
          sendProtocolErrorAndClose(socket, err.message);
        });

        socket.on("data", (chunk: Buffer) => {
          if (handled) return;
          if (!accepting) {
            handled = true;
            clearRequestTimeout();
            sendProtocolErrorAndClose(socket, "Build service is closing.");
            return;
          }
          const result = reader.push(chunk);
          if (result._tag === "incomplete") return;
          handled = true;
          clearRequestTimeout();

          if (result._tag === "error") {
            sendProtocolErrorAndClose(socket, result.error.message);
            return;
          }

          if (result.frame.kind === FRAME_KIND.SNAPSHOT_REQUEST) {
            runHandler(
              queue.snapshot.pipe(
                Effect.flatMap(encodeSnapshot),
                Effect.tap((json) =>
                  Effect.sync(() => {
                    if (!socket.destroyed && !socket.writableEnded) {
                      socket.end(encodeFrame(FRAME_KIND.SNAPSHOT, json));
                    }
                  }),
                ),
                Effect.catch(() =>
                  Effect.sync(() => {
                    sendProtocolErrorAndClose(socket, "Failed to encode build service snapshot.");
                  }),
                ),
              ),
            );
            return;
          }

          if (result.frame.kind === FRAME_KIND.CONTROL_REQUEST) {
            const rawText = Buffer.from(result.frame.payload).toString("utf8");
            runHandler(
              decodeControlRequest(rawText).pipe(
                Effect.flatMap((request) => {
                  // Key check only prevents agents' ordinary build commands from mutating state.
                  if (request.key === undefined || !constantTimeEqual(request.key, controlKey)) {
                    return Effect.sync(() => {
                      sendProtocolErrorAndClose(socket, UNAUTHORIZED_CONTROL_ERROR);
                    });
                  }
                  return queue
                    .setMode({
                      mode: request.mode,
                      reason: request.reason,
                    })
                    .pipe(
                      Effect.flatMap((snapshot) =>
                        encodeSnapshot(snapshot).pipe(
                          Effect.tap((json) =>
                            Effect.sync(() => {
                              if (!socket.destroyed && !socket.writableEnded) {
                                socket.end(encodeFrame(FRAME_KIND.CONTROL_REPLY, json));
                              }
                            }),
                          ),
                          Effect.catch(() =>
                            Effect.sync(() => {
                              sendProtocolErrorAndClose(
                                socket,
                                "Failed to encode build service snapshot.",
                              );
                            }),
                          ),
                        ),
                      ),
                    );
                }),
                Effect.catch((error) =>
                  Effect.sync(() => {
                    const message =
                      error._tag === "BuildQueueClosingError"
                        ? "Build service is closing."
                        : "Malformed control request payload.";
                    sendProtocolErrorAndClose(socket, message);
                  }),
                ),
              ),
            );
            return;
          }

          const rawText = Buffer.from(result.frame.payload).toString("utf8");
          const callerId = `caller-${nextCallerSeq++}`;
          const writer = makeCallerWriter(callerId, socket);
          callerWriters.set(socket, writer);

          // Listen before submitting: a close that lands while submit runs must still detach.
          let submittedBuildId: number | undefined;
          socket.once("close", () => {
            if (accepting && submittedBuildId !== undefined) {
              runHandler(queue.detachCaller(submittedBuildId, writer.caller));
            }
          });

          runHandler(
            decodeRunRequest(rawText).pipe(
              Effect.flatMap((request) => queue.submit(request, writer.caller)),
              Effect.flatMap((outcome) => {
                if (outcome._tag === "bypassed") return Effect.void;
                submittedBuildId = outcome.buildId;
                return writer.isClosed()
                  ? queue.detachCaller(outcome.buildId, writer.caller)
                  : Effect.void;
              }),
              Effect.catch((error) =>
                Effect.sync(() => {
                  const message =
                    error._tag === "BuildLogOpenError"
                      ? "Build service could not open build log."
                      : "Malformed build request payload.";
                  sendProtocolErrorAndClose(socket, message);
                }),
              ),
            ),
          );
        });
      });

      const onError = (cause: Error) => {
        resume(
          Effect.fail(
            new SocketServerListenError({
              socketPath: paths.socketPath,
              cause,
            }),
          ),
        );
      };

      srv.once("error", onError);
      srv.listen(paths.socketPath, () => {
        srv.off("error", onError);
        try {
          NodeFS.chmodSync(paths.socketPath, 0o600);
        } catch (cause) {
          srv.close();
          resume(
            Effect.fail(
              new SocketServerListenError({
                socketPath: paths.socketPath,
                cause,
              }),
            ),
          );
          return;
        }
        resume(Effect.succeed(srv));
      });
    }),
    (srv) =>
      Effect.gen(function* () {
        accepting = false;
        let resolveServerClosed!: () => void;
        const serverClosed = new Promise<void>((resolve) => {
          resolveServerClosed = resolve;
        });

        // Stop accepting first so no new submit can start while stopping builds.
        yield* Effect.sync(() => {
          srv.close(() => {
            resolveServerClosed();
          });
          try {
            NodeFS.unlinkSync(paths.socketPath);
          } catch {
            // Socket file may already be removed.
          }
          for (const [socket, clearTimer] of pendingRequestSockets) {
            clearTimer();
            sendProtocolErrorAndClose(socket, "Build service is closing.");
          }
          pendingRequestSockets.clear();
        });

        // Stop running builds and release waiting callers before clearing handlers so nothing starts on the way out.
        yield* queue.shutdown;
        yield* FiberSet.clear(handlerFibers);

        // End any remaining non-build sockets so callers with exit/bypass frames can flush and close cleanly.
        yield* Effect.sync(() => {
          for (const socket of activeSockets) {
            const writer = callerWriters.get(socket);
            if (writer !== undefined && writer.isEnding()) {
              continue;
            }
            if (!socket.destroyed && !socket.writableEnded) {
              sendProtocolErrorAndClose(socket, "Build service is closing.");
            }
          }
        });

        yield* Effect.timeoutOption(
          Effect.promise(() => serverClosed),
          Duration.millis(DEFAULT_SHUTDOWN_DRAIN_MS),
        );

        yield* Effect.sync(() => {
          for (const socket of activeSockets) {
            socket.destroy();
          }
          activeSockets.clear();
          callerWriters.clear();
        });
      }),
  );

  void server;
  return { socketPath: paths.socketPath } satisfies RunningSocketServer;
});

export const readBuildServiceSnapshot = Effect.fn("SocketServer.readSnapshot")(function* (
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

export const sendBuildServiceControl = Effect.fn("SocketServer.sendControl")(function* (input: {
  readonly socketPath: string;
  readonly key: string;
  readonly mode: QueueMode;
  readonly reason?: string | undefined;
}): Effect.fn.Return<BuildServiceSnapshot, BuildServiceControlError> {
  const payload = yield* encodeControlRequest({
    key: input.key,
    mode: input.mode,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new BuildServiceControlError({
          socketPath: input.socketPath,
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

    const socket = NodeNet.createConnection(input.socketPath);
    const reader = makeSingleFrameReader({
      allowedKinds: CONTROL_RESPONSE_KINDS,
      maxBytes: MAX_RESPONSE_FRAME_BYTES,
    });

    socket.once("error", (cause) => {
      settle(
        Effect.fail(
          new BuildServiceControlError({
            socketPath: input.socketPath,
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
              socketPath: input.socketPath,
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
            new BuildServiceControlError({
              socketPath: input.socketPath,
              reason: text.trim() === UNAUTHORIZED_CONTROL_ERROR ? "unauthorized" : "server-error",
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
            socketPath: input.socketPath,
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
          socketPath: input.socketPath,
          reason: "decode",
          cause,
        }),
    ),
  );
});
