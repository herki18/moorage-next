// oxlint-disable effecttsgo/node-builtin-import -- async buffered log files use Node WriteStream for non-blocking writes and clean finish draining.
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

export interface BuildLogWriter {
  readonly path: string;
  readonly write: (chunk: Uint8Array) => void;
  readonly close: Effect.Effect<void>;
}

export class BuildLogStore extends Context.Service<
  BuildLogStore,
  {
    readonly open: (buildId: number) => Effect.Effect<BuildLogWriter, BuildLogOpenError>;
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
                  stream.write(truncationNotice(maxLogBytes));
                  return;
                }
                if (chunk.length <= remaining) {
                  bytesWritten += chunk.length;
                  stream.write(chunk);
                  return;
                }
                bytesWritten += remaining;
                truncated = true;
                stream.write(chunk.subarray(0, remaining));
                stream.write(truncationNotice(maxLogBytes));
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

      return BuildLogStore.of({ open });
    }),
  );

export const makeMemoryLogStore = (options?: { readonly maxLogBytes?: number | undefined }) => {
  const maxLogBytes = options?.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const logs = new Map<number, Array<Uint8Array>>();
  const closedIds = new Set<number>();

  const service = BuildLogStore.of({
    open: Effect.fn("BuildLogStore.open")((buildId) =>
      Effect.sync(() => {
        const chunks: Array<Uint8Array> = [];
        logs.set(buildId, chunks);
        closedIds.delete(buildId);
        let bytesWritten = 0;
        let truncated = false;
        let closed = false;

        return {
          path: `memory://logs/${buildId}.log`,
          write(chunk) {
            if (closed || truncated || chunk.length === 0) return;
            const remaining = maxLogBytes - bytesWritten;
            if (remaining <= 0) {
              truncated = true;
              chunks.push(truncationNotice(maxLogBytes));
              return;
            }
            if (chunk.length <= remaining) {
              bytesWritten += chunk.length;
              chunks.push(new Uint8Array(chunk));
              return;
            }
            bytesWritten += remaining;
            truncated = true;
            chunks.push(new Uint8Array(chunk.subarray(0, remaining)));
            chunks.push(truncationNotice(maxLogBytes));
          },
          close: Effect.sync(() => {
            closed = true;
            closedIds.add(buildId);
          }),
        } satisfies BuildLogWriter;
      }),
    ),
  });

  const readText = (buildId: number): string =>
    Buffer.concat(logs.get(buildId) ?? []).toString("utf8");

  const isClosed = (buildId: number): boolean => closedIds.has(buildId);

  return { service, layer: Layer.succeed(BuildLogStore, service), readText, isClosed };
};
