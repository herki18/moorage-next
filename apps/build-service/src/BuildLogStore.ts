// oxlint-disable effecttsgo/node-builtin-import -- async buffered log files use Node WriteStream and positional file reads.
import * as NodeFS from "node:fs";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const DEFAULT_MAX_LOG_BYTES = 16 * 1024 * 1024;

export class BuildLogOpenError extends Schema.TaggedError<BuildLogOpenError>()(
  "BuildLogOpenError",
  {
    logPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to open build log at ${this.logPath}.`;
  }
}

export class BuildLogReadError extends Schema.TaggedError<BuildLogReadError>()(
  "BuildLogReadError",
  {
    logPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read build log at ${this.logPath}.`;
  }
}

export interface BuildLogChunkResult {
  readonly data: Uint8Array;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalBytes: number;
  readonly eof: boolean;
}

export interface BuildLogWriter {
  readonly path: string;
  readonly write: (chunk: Uint8Array) => void;
  readonly bytesWritten: () => number;
  readonly close: Effect.Effect<void>;
}

export class BuildLogStore extends Context.Service<
  BuildLogStore,
  {
    readonly open: (buildId: number) => Effect.Effect<BuildLogWriter, BuildLogOpenError>;
    readonly readChunk: (input: {
      readonly logPath: string;
      readonly offset: number;
      readonly maxBytes: number;
    }) => Effect.Effect<BuildLogChunkResult, BuildLogReadError>;
    readonly statSize: (logPath: string) => Effect.Effect<number>;
  }
>()("@t3tools/build-service/BuildLogStore") {}

const truncationNotice = (maxLogBytes: number): Uint8Array =>
  Buffer.from(`\n[builds] log truncated at ${maxLogBytes} bytes.\n`, "utf8");

export const layerFile = (options: {
  readonly logsDir: string;
  readonly maxLogBytes?: number | undefined;
}) =>
  Layer.effect(
    BuildLogStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;

      yield* fs.makeDirectory(options.logsDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fs.chmod(options.logsDir, 0o700)),
        Effect.mapError(
          (cause) =>
            new BuildLogOpenError({
              logPath: options.logsDir,
              cause,
            }),
        ),
      );

      const open: BuildLogStore["Service"]["open"] = Effect.fn("BuildLogStore.open")(
        function* (buildId) {
          const logPath = path.join(options.logsDir, `${buildId}.log`);
          return yield* Effect.try({
            try: () => {
              const stream = NodeFS.createWriteStream(logPath, { flags: "w", mode: 0o600 });
              let bytesWritten = 0;
              let totalEmittedBytes = 0;
              let truncated = false;
              let closed = false;
              let failed = false;

              stream.on("error", () => {
                failed = true;
              });

              const write = (chunk: Uint8Array) => {
                if (closed || failed || truncated || chunk.length === 0) return;
                const remaining = maxLogBytes - bytesWritten;
                if (remaining <= 0) {
                  truncated = true;
                  const notice = truncationNotice(maxLogBytes);
                  totalEmittedBytes += notice.length;
                  stream.write(notice);
                  return;
                }
                if (chunk.length <= remaining) {
                  bytesWritten += chunk.length;
                  totalEmittedBytes += chunk.length;
                  stream.write(chunk);
                  return;
                }
                bytesWritten += remaining;
                truncated = true;
                const notice = truncationNotice(maxLogBytes);
                totalEmittedBytes += remaining + notice.length;
                stream.write(chunk.subarray(0, remaining));
                stream.write(notice);
              };

              const close = Effect.callback<void>((resume) => {
                if (closed || failed || stream.writableEnded) {
                  closed = true;
                  resume(Effect.void);
                  return;
                }
                closed = true;
                let settled = false;
                const done = () => {
                  if (settled) return;
                  settled = true;
                  resume(Effect.void);
                };
                stream.once("finish", done);
                stream.once("close", done);
                stream.once("error", done);
                stream.end();
              });

              return {
                path: logPath,
                write,
                bytesWritten: () => totalEmittedBytes,
                close,
              } satisfies BuildLogWriter;
            },
            catch: (cause) =>
              new BuildLogOpenError({
                logPath,
                cause,
              }),
          });
        },
      );

      const readChunk: BuildLogStore["Service"]["readChunk"] = Effect.fn("BuildLogStore.readChunk")(
        function* (input) {
          return yield* Effect.tryPromise({
            try: async (): Promise<BuildLogChunkResult> => {
              let handle: NodeFS.promises.FileHandle;
              try {
                handle = await NodeFS.promises.open(input.logPath, "r");
              } catch (cause) {
                if (
                  typeof cause === "object" &&
                  cause !== null &&
                  "code" in cause &&
                  cause.code === "ENOENT"
                ) {
                  return {
                    data: new Uint8Array(0),
                    offset: 0,
                    nextOffset: 0,
                    totalBytes: 0,
                    eof: true,
                  };
                }
                throw cause;
              }
              try {
                const info = await handle.stat();
                const totalBytes = Math.max(0, info.size);
                const startOffset = Math.min(Math.max(0, Math.floor(input.offset)), totalBytes);
                const toRead = Math.min(
                  Math.max(1, Math.floor(input.maxBytes)),
                  totalBytes - startOffset,
                );
                if (toRead <= 0) {
                  return {
                    data: new Uint8Array(0),
                    offset: startOffset,
                    nextOffset: startOffset,
                    totalBytes,
                    eof: true,
                  };
                }
                const buf = Buffer.allocUnsafe(toRead);
                const { bytesRead } = await handle.read(buf, 0, toRead, startOffset);
                const nextOffset = startOffset + bytesRead;
                return {
                  data: buf.subarray(0, bytesRead),
                  offset: startOffset,
                  nextOffset,
                  totalBytes,
                  eof: nextOffset >= totalBytes,
                };
              } finally {
                await handle.close();
              }
            },
            catch: (cause) =>
              new BuildLogReadError({
                logPath: input.logPath,
                cause,
              }),
          });
        },
      );

      const statSize: BuildLogStore["Service"]["statSize"] = Effect.fn("BuildLogStore.statSize")(
        function* (logPath) {
          return yield* fs.stat(logPath).pipe(
            Effect.map((info) => Math.max(0, Number(info.size))),
            Effect.orElseSucceed(() => 0),
          );
        },
      );

      return BuildLogStore.of({ open, readChunk, statSize });
    }),
  );

export const makeMemoryLogStore = (options?: { readonly maxLogBytes?: number | undefined }) => {
  const maxLogBytes = options?.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const logs = new Map<number, Array<Uint8Array>>();
  const logsByPath = new Map<string, Array<Uint8Array>>();
  const closedIds = new Set<number>();

  const service = BuildLogStore.of({
    open: Effect.fn("BuildLogStore.open")((buildId) =>
      Effect.sync(() => {
        const chunks: Array<Uint8Array> = [];
        const logPath = `memory://logs/${buildId}.log`;
        logs.set(buildId, chunks);
        logsByPath.set(logPath, chunks);
        closedIds.delete(buildId);
        let bytesWritten = 0;
        let totalEmittedBytes = 0;
        let truncated = false;
        let closed = false;

        return {
          path: logPath,
          write(chunk) {
            if (closed || truncated || chunk.length === 0) return;
            const remaining = maxLogBytes - bytesWritten;
            if (remaining <= 0) {
              truncated = true;
              const notice = truncationNotice(maxLogBytes);
              totalEmittedBytes += notice.length;
              chunks.push(notice);
              return;
            }
            if (chunk.length <= remaining) {
              bytesWritten += chunk.length;
              totalEmittedBytes += chunk.length;
              chunks.push(new Uint8Array(chunk));
              return;
            }
            bytesWritten += remaining;
            truncated = true;
            const notice = truncationNotice(maxLogBytes);
            totalEmittedBytes += remaining + notice.length;
            chunks.push(new Uint8Array(chunk.subarray(0, remaining)));
            chunks.push(notice);
          },
          bytesWritten: () => totalEmittedBytes,
          close: Effect.sync(() => {
            closed = true;
            closedIds.add(buildId);
          }),
        } satisfies BuildLogWriter;
      }),
    ),
    readChunk: Effect.fn("BuildLogStore.readChunk")((input) =>
      Effect.sync(() => {
        const merged = Buffer.concat(logsByPath.get(input.logPath) ?? []);
        const totalBytes = merged.length;
        const startOffset = Math.min(Math.max(0, Math.floor(input.offset)), totalBytes);
        const endOffset = Math.min(
          totalBytes,
          startOffset + Math.max(1, Math.floor(input.maxBytes)),
        );
        return {
          data: new Uint8Array(merged.subarray(startOffset, endOffset)),
          offset: startOffset,
          nextOffset: endOffset,
          totalBytes,
          eof: endOffset >= totalBytes,
        } satisfies BuildLogChunkResult;
      }),
    ),
    statSize: Effect.fn("BuildLogStore.statSize")((logPath) =>
      Effect.sync(() => {
        const chunks = logsByPath.get(logPath);
        if (chunks === undefined) return 0;
        let size = 0;
        for (const chunk of chunks) {
          size += chunk.length;
        }
        return size;
      }),
    ),
  });

  const readText = (buildId: number): string =>
    Buffer.concat(logs.get(buildId) ?? []).toString("utf8");

  const isClosed = (buildId: number): boolean => closedIds.has(buildId);

  return { service, layer: Layer.succeed(BuildLogStore, service), readText, isClosed };
};
