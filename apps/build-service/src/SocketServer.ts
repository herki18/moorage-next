// oxlint-disable effecttsgo/node-builtin-import -- Unix domain socket transport requires node:net, node:path and node:fs for socket permissions.
// oxlint-disable effecttsgo/global-timers -- Per-connection initial frame deadline and watch coalescing run on raw net.Socket event handlers.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  constantTimeEqual,
  ensureControlKey,
  type ControlKeyError,
} from "@t3tools/build-service-client/control-key";
import type { RuntimePaths } from "@t3tools/build-service-client/paths";
import {
  BuildLogReadReplyJson,
  BuildLogReadRequestJson,
  BuildRunRequestJson,
  BuildServiceSnapshotJson,
  FRAME_KIND,
  MAX_REQUEST_FRAME_BYTES,
  QueueControlRequestJson,
  UNAUTHORIZED_CONTROL_ERROR,
  encodeFrame,
  makeMultiFrameReader,
  makeSingleFrameReader,
  type BuildServiceSnapshot,
  type FrameKind,
} from "@t3tools/build-service-client/protocol";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildQueue from "./BuildQueue.ts";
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
  FRAME_KIND.WATCH_REQUEST,
  FRAME_KIND.LOG_READ_REQUEST,
]);

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_WATCHER_BUFFER_BYTES = 4 * 1024 * 1024;
// A caller this far behind slows its build down.
const MAX_CALLER_LAG_BYTES = 256 * 1024;
const DEFAULT_SHUTDOWN_DRAIN_MS = 2_000;
// A finished build's caller may still be reading its last output, but waiting ones give up after 60 s.
const UNREAD_OUTPUT_DRAIN_MS = 10_000;
const WATCH_COALESCE_MS = 250;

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

const decodeRunRequest = Schema.decodeUnknownEffect(BuildRunRequestJson);
const decodeControlRequest = Schema.decodeUnknownEffect(QueueControlRequestJson);
const decodeLogReadRequest = Schema.decodeUnknownEffect(BuildLogReadRequestJson);
const encodeLogReadReply = Schema.encodeEffect(BuildLogReadReplyJson);
const encodeSnapshot = Schema.encodeEffect(BuildServiceSnapshotJson);

interface CallerWriter {
  readonly caller: BuildQueue.BuildCaller;
  readonly markOutputClosed: (stream: "o" | "e") => void;
  readonly isClosed: () => boolean;
  readonly isEnding: () => boolean;
}

const makeCallerWriter = (id: string, socket: NodeNet.Socket): CallerWriter => {
  let ending = false;
  const closedOutputs = new Set<"o" | "e">();
  const isClosed = () => socket.destroyed;

  const sendFrame = (kind: FrameKind, payload: Uint8Array | string) => {
    if (!socket.destroyed && !socket.writableEnded) socket.write(encodeFrame(kind, payload));
  };
  const sendLastFrame = (kind: FrameKind, payload: string) => {
    if (socket.destroyed || socket.writableEnded) return;
    ending = true;
    socket.end(encodeFrame(kind, payload));
  };

  return {
    caller: {
      id,
      sendAck: (buildId) => sendFrame(FRAME_KIND.ACK, String(buildId)),
      sendOutput: (stream, data) =>
        sendFrame(stream === "o" ? FRAME_KIND.STDOUT : FRAME_KIND.STDERR, data),
      sendExit: (exitCode) => sendLastFrame(FRAME_KIND.EXIT, String(exitCode)),
      sendBypass: (reason) => sendLastFrame(FRAME_KIND.BYPASS, reason),
      sendRetry: (askedAt) => sendLastFrame(FRAME_KIND.RETRY, String(askedAt)),
      isClosed,
      behindBytes: () => (socket.writableLength > MAX_CALLER_LAG_BYTES ? socket.writableLength : 0),
      caughtUp: Effect.callback<void>((resume) => {
        if (socket.destroyed || !socket.writableNeedDrain) return resume(Effect.void);
        const stopListening = () => {
          socket.off("drain", done);
          socket.off("close", done);
        };
        const done = () => {
          stopListening();
          resume(Effect.void);
        };
        socket.once("drain", done);
        socket.once("close", done);
        return Effect.sync(stopListening);
      }),
      disconnect: () => socket.destroy(),
      isOutputClosed: (stream) => closedOutputs.has(stream),
    },
    markOutputClosed: (stream) => closedOutputs.add(stream),
    isClosed,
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
    readonly watchCoalesceMs?: number | undefined;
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
  const clock = yield* Clock.Clock;
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const watchCoalesceMs = options?.watchCoalesceMs ?? WATCH_COALESCE_MS;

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

  // Stand-ins that find no service look at the age of this file to tell a restart from no service.
  const restartingPath = NodePath.join(paths.socketDir, "restarting");

  const handlerFibers = yield* FiberSet.make<void, never>();
  const runHandler = yield* FiberSet.runtime(handlerFibers)<never>();

  const activeSockets = new Set<NodeNet.Socket>();
  const pendingRequestSockets = new Map<NodeNet.Socket, () => void>();
  const callerWriters = new Map<NodeNet.Socket, CallerWriter>();
  const watchSockets = new Set<NodeNet.Socket>();
  let accepting = true;
  let nextCallerSeq = 1;

  let unsubscribeWatchChanges: (() => void) | undefined;
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  let watchInFlight = false;
  let watchDirty = false;
  let lastWatchBroadcastMs = 0;

  const stopWatchDispatch = () => {
    if (watchTimer !== undefined) {
      clearTimeout(watchTimer);
      watchTimer = undefined;
    }
    if (unsubscribeWatchChanges !== undefined) {
      unsubscribeWatchChanges();
      unsubscribeWatchChanges = undefined;
    }
    watchDirty = false;
  };

  const writeSnapshotToWatcher = (socket: NodeNet.Socket, framed: Buffer) => {
    if (socket.destroyed || socket.writableEnded) return;
    if (socket.writableLength + framed.length > MAX_WATCHER_BUFFER_BYTES) {
      watchSockets.delete(socket);
      socket.destroy();
      return;
    }
    socket.write(framed);
  };

  const flushWatchBroadcast = () => {
    if (!accepting || watchSockets.size === 0) return;
    if (watchInFlight) {
      watchDirty = true;
      return;
    }
    watchInFlight = true;
    watchDirty = false;
    lastWatchBroadcastMs = clock.currentTimeMillisUnsafe();
    runHandler(
      queue.snapshot.pipe(
        Effect.flatMap(encodeSnapshot),
        Effect.tap((json) =>
          Effect.sync(() => {
            if (!accepting || watchSockets.size === 0) return;
            const framed = encodeFrame(FRAME_KIND.SNAPSHOT, json);
            for (const socket of Array.from(watchSockets)) {
              writeSnapshotToWatcher(socket, framed);
            }
          }),
        ),
        Effect.catch(() => Effect.void),
        Effect.ensuring(
          Effect.sync(() => {
            watchInFlight = false;
            if (watchDirty && accepting && watchSockets.size > 0) {
              watchDirty = false;
              scheduleWatchBroadcast();
            }
          }),
        ),
      ),
    );
  };

  const scheduleWatchBroadcast = () => {
    if (!accepting || watchSockets.size === 0) return;
    if (watchInFlight) {
      watchDirty = true;
      return;
    }
    if (watchTimer !== undefined) return;
    const elapsed = clock.currentTimeMillisUnsafe() - lastWatchBroadcastMs;
    const delay = elapsed >= watchCoalesceMs ? 0 : watchCoalesceMs - elapsed;
    if (delay === 0) {
      flushWatchBroadcast();
      return;
    }
    watchTimer = setTimeout(() => {
      watchTimer = undefined;
      flushWatchBroadcast();
    }, delay);
    watchTimer.unref();
  };

  const addWatcher = (socket: NodeNet.Socket) => {
    watchSockets.add(socket);
    if (unsubscribeWatchChanges === undefined) {
      unsubscribeWatchChanges = queue.subscribeChanges(() => {
        scheduleWatchBroadcast();
      });
    }
    socket.once("close", () => {
      watchSockets.delete(socket);
      if (watchSockets.size === 0) {
        stopWatchDispatch();
      }
    });
    runHandler(
      queue.snapshot.pipe(
        Effect.flatMap(encodeSnapshot),
        Effect.tap((json) =>
          Effect.sync(() => {
            if (!accepting || !watchSockets.has(socket)) return;
            writeSnapshotToWatcher(socket, encodeFrame(FRAME_KIND.SNAPSHOT, json));
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            watchSockets.delete(socket);
            sendProtocolErrorAndClose(socket, "Failed to encode build service snapshot.");
          }),
        ),
      ),
    );
  };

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
          watchSockets.delete(socket);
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

        let onLaterData: ((chunk: Buffer) => void) | undefined;
        socket.on("data", (chunk: Buffer) => {
          if (handled) {
            onLaterData?.(chunk);
            return;
          }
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

          if (result.frame.kind === FRAME_KIND.WATCH_REQUEST) {
            addWatcher(socket);
            return;
          }

          if (result.frame.kind === FRAME_KIND.LOG_READ_REQUEST) {
            const rawText = Buffer.from(result.frame.payload).toString("utf8");
            runHandler(
              decodeLogReadRequest(rawText).pipe(
                Effect.flatMap((request) => queue.readLog(request)),
                Effect.flatMap(encodeLogReadReply),
                Effect.tap((json) =>
                  Effect.sync(() => {
                    if (!socket.destroyed && !socket.writableEnded) {
                      socket.end(encodeFrame(FRAME_KIND.LOG_READ_REPLY, json));
                    }
                  }),
                ),
                Effect.catch((error) =>
                  Effect.sync(() => {
                    const message =
                      error._tag === "BuildLogNotFoundError"
                        ? error.message
                        : error._tag === "BuildLogReadError"
                          ? "Failed to read build log."
                          : "Malformed log read request payload.";
                    sendProtocolErrorAndClose(socket, message);
                  }),
                ),
              ),
            );
            return;
          }

          if (result.frame.kind === FRAME_KIND.CONTROL_REQUEST) {
            const rawText = Buffer.from(result.frame.payload).toString("utf8");
            const replyWithSnapshot = <E>(action: Effect.Effect<BuildServiceSnapshot, E>) =>
              action.pipe(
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
            runHandler(
              decodeControlRequest(rawText).pipe(
                Effect.flatMap((request) => {
                  if (
                    request.action === "stop" &&
                    request.key === undefined &&
                    request.requester !== undefined
                  ) {
                    return replyWithSnapshot(
                      queue.stopBuild(request.buildId, { requester: request.requester }),
                    );
                  }
                  // Key check only prevents agents' ordinary build commands from mutating state.
                  if (request.key === undefined || !constantTimeEqual(request.key, controlKey)) {
                    return Effect.sync(() => {
                      sendProtocolErrorAndClose(socket, UNAUTHORIZED_CONTROL_ERROR);
                    });
                  }
                  const actionEffect =
                    request.action === "stop"
                      ? queue.stopBuild(request.buildId)
                      : queue.setMode({
                          mode: request.mode,
                          reason: request.reason,
                        });
                  return replyWithSnapshot(actionEffect);
                }),
                Effect.catch((error) =>
                  Effect.sync(() => {
                    const message =
                      error._tag === "BuildQueueClosingError"
                        ? "Build service is closing."
                        : error._tag === "BuildNotYoursError"
                          ? error.message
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

          const laterFrames = makeMultiFrameReader({
            allowedKinds: new Set([FRAME_KIND.OUTPUT_CLOSED]),
            maxBytes: 1,
          });
          onLaterData = (data) => {
            for (const event of laterFrames.push(data)) {
              if (event._tag === "error") continue;
              writer.markOutputClosed(event.frame.payload[0] === 0x65 ? "e" : "o");
              if (submittedBuildId !== undefined) {
                runHandler(queue.syncClosedOutput(submittedBuildId));
              }
            }
          };

          runHandler(
            decodeRunRequest(rawText).pipe(
              Effect.tap((request) =>
                Effect.sync(() => {
                  // A killed caller leaves this behind.
                  const inputSocket = request.launch?.input?.socket;
                  if (inputSocket === undefined) return;
                  if (NodePath.dirname(inputSocket) !== paths.socketDir) return;
                  const remove = () => NodeFS.rm(inputSocket, { force: true }, () => {});
                  if (socket.destroyed) remove();
                  else socket.once("close", remove);
                }),
              ),
              Effect.flatMap((request) => queue.submit(request, writer.caller)),
              Effect.flatMap((outcome) => {
                if (outcome._tag === "bypassed") return Effect.void;
                submittedBuildId = outcome.buildId;
                return writer.isClosed()
                  ? queue.detachCaller(outcome.buildId, writer.caller)
                  : queue.syncClosedOutput(outcome.buildId);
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
        NodeFS.rmSync(restartingPath, { force: true });
        resume(Effect.succeed(srv));
      });
    }),
    (srv) =>
      Effect.gen(function* () {
        accepting = false;
        stopWatchDispatch();
        let resolveServerClosed!: () => void;
        const serverClosed = new Promise<void>((resolve) => {
          resolveServerClosed = resolve;
        });

        // Stop accepting first so no new submit can start while stopping builds.
        yield* Effect.sync(() => {
          try {
            NodeFS.writeFileSync(restartingPath, "", { mode: 0o600 });
          } catch {
            // Commands then run directly until the service is back.
          }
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
          // Close watch streams cleanly without error frames so clients recognize service shutdown.
          for (const socket of Array.from(watchSockets)) {
            if (!socket.destroyed && !socket.writableEnded) {
              socket.end();
            }
          }
          watchSockets.clear();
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

        const hasUnreadOutput = [...callerWriters].some(
          ([socket, writer]) => writer.isEnding() && !socket.destroyed && socket.writableLength > 0,
        );
        yield* Effect.timeoutOption(
          Effect.promise(() => serverClosed),
          Duration.millis(hasUnreadOutput ? UNREAD_OUTPUT_DRAIN_MS : DEFAULT_SHUTDOWN_DRAIN_MS),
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
