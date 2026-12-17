// oxlint-disable effecttsgo/node-builtin-import -- Unix domain socket transport requires node:net and node:fs for socket permissions.
// oxlint-disable effecttsgo/global-timers -- Per-connection initial frame deadline runs in raw net.Socket event handlers.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as BuildQueue from "./BuildQueue.ts";
import {
  BuildRunRequestJson,
  BuildServiceSnapshotJson,
  FRAME_KIND,
  MAX_REQUEST_FRAME_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  encodeFrame,
  makeSingleFrameReader,
  type BuildServiceSnapshot,
  type FrameKind,
} from "./Protocol.ts";
import type { RuntimePaths } from "./RuntimePaths.ts";
import {
  acquireServiceLock,
  type BuildServiceAlreadyRunningError,
  type ServiceLockError,
  type UnsafeRuntimeDirectoryError,
} from "./ServiceLock.ts";

const REQUEST_FRAME_KINDS = new Set<number>([FRAME_KIND.RUN_REQUEST, FRAME_KIND.SNAPSHOT_REQUEST]);
const SNAPSHOT_RESPONSE_KINDS = new Set<number>([FRAME_KIND.SNAPSHOT, FRAME_KIND.ERROR]);

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_CALLER_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_SHUTDOWN_DRAIN_MS = 150;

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

const decodeRunRequest = Schema.decodeUnknownEffect(BuildRunRequestJson);
const encodeSnapshot = Schema.encodeEffect(BuildServiceSnapshotJson);
const decodeSnapshot = Schema.decodeUnknownEffect(BuildServiceSnapshotJson);

interface CallerWriter {
  readonly caller: BuildQueue.BuildCaller;
  readonly isClosed: () => boolean;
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
      sendOutput: (stream, data) => {
        enqueueFrame(stream === "o" ? FRAME_KIND.STDOUT : FRAME_KIND.STDERR, data, false);
      },
      sendExit: (exitCode) => {
        enqueueFrame(FRAME_KIND.EXIT, String(exitCode), true);
      },
      sendBypass: (reason) => {
        enqueueFrame(FRAME_KIND.BYPASS, reason, true);
      },
    },
    isClosed: () => closed || socket.destroyed,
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
  | SocketServerListenError,
  BuildQueue.BuildQueue | Scope.Scope
> {
  const queue = yield* BuildQueue.BuildQueue;
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  yield* acquireServiceLock({
    stateDir: paths.stateDir,
    socketDir: paths.socketDir,
    lockPath: paths.lockPath,
  });

  // Safe to remove stale socket path because we hold the exclusive service lock.
  yield* Effect.sync(() => {
    try {
      NodeFS.unlinkSync(paths.socketPath);
    } catch {
      // No stale socket file present.
    }
  });

  const activeSockets = new Set<NodeNet.Socket>();
  let nextCallerSeq = 1;

  const services = yield* Effect.context<never>();
  const runEffectWithServices = Effect.runPromiseWith(services);
  const runEffect = (effect: Effect.Effect<void, never, never>) => {
    void runEffectWithServices(effect).catch(() => {});
  };

  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, SocketServerListenError>((resume) => {
      const srv = NodeNet.createServer((socket) => {
        activeSockets.add(socket);
        socket.once("close", () => {
          activeSockets.delete(socket);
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
          sendProtocolErrorAndClose(socket, "Request timed out before a complete frame arrived.");
        }, requestTimeoutMs);
        timeout.unref();

        const clearRequestTimeout = () => {
          clearTimeout(timeout);
        };

        socket.once("end", () => {
          if (handled) return;
          handled = true;
          clearRequestTimeout();
          const err = reader.eof();
          sendProtocolErrorAndClose(socket, err.message);
        });

        socket.on("data", (chunk: Buffer) => {
          if (handled) return;
          const result = reader.push(chunk);
          if (result._tag === "incomplete") return;
          handled = true;
          clearRequestTimeout();

          if (result._tag === "error") {
            sendProtocolErrorAndClose(socket, result.error.message);
            return;
          }

          if (result.frame.kind === FRAME_KIND.SNAPSHOT_REQUEST) {
            runEffect(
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

          const rawText = Buffer.from(result.frame.payload).toString("utf8");
          const callerId = `caller-${nextCallerSeq++}`;
          const writer = makeCallerWriter(callerId, socket);

          runEffect(
            decodeRunRequest(rawText).pipe(
              Effect.flatMap((request) => queue.submit(request, writer.caller)),
              Effect.flatMap((outcome) => {
                if (outcome._tag === "bypass") return Effect.void;
                if (writer.isClosed()) {
                  return queue.detachCaller(outcome.buildId, writer.caller);
                }
                return Effect.sync(() => {
                  socket.once("close", () => {
                    runEffect(queue.detachCaller(outcome.buildId, writer.caller));
                  });
                });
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
        yield* queue.stopAll("stopped: the build service is closing.");
        const closeServer = Effect.callback<void>((resume) => {
          srv.close(() => {
            resume(Effect.void);
          });
        });
        yield* Effect.timeoutOption(closeServer, Duration.millis(DEFAULT_SHUTDOWN_DRAIN_MS));
        yield* Effect.sync(() => {
          for (const socket of activeSockets) {
            socket.destroy();
          }
          activeSockets.clear();
          try {
            NodeFS.unlinkSync(paths.socketPath);
          } catch {
            // Socket file may already be removed.
          }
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
