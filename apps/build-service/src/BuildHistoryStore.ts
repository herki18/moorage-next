import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  BuildHistoryEntryJson,
  type BuildHistoryEntry,
} from "@t3tools/build-service-client/protocol";

export const DEFAULT_MAX_IN_MEMORY_HISTORY = 200;

export class BuildHistoryReadError extends Schema.TaggedError<BuildHistoryReadError>()(
  "BuildHistoryReadError",
  {
    historyPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read build history at ${this.historyPath}.`;
  }
}

export class BuildHistoryWriteError extends Schema.TaggedError<BuildHistoryWriteError>()(
  "BuildHistoryWriteError",
  {
    historyPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to append build history at ${this.historyPath}.`;
  }
}

export interface LoadedBuildHistory {
  readonly nextId: number;
  readonly entries: ReadonlyArray<BuildHistoryEntry>;
  readonly skippedCorruptLines: number;
}

export class BuildHistoryStore extends Context.Service<
  BuildHistoryStore,
  {
    readonly load: Effect.Effect<LoadedBuildHistory, BuildHistoryReadError>;
    readonly append: (entry: BuildHistoryEntry) => Effect.Effect<void, BuildHistoryWriteError>;
  }
>()("@t3tools/build-service/BuildHistoryStore") {}

const decodeHistoryLine = Schema.decodeUnknownEffect(BuildHistoryEntryJson);
const encodeHistoryLine = Schema.encodeEffect(BuildHistoryEntryJson);

export const layerFile = (options: {
  readonly historyPath: string;
  readonly maxInMemoryHistory?: number | undefined;
}) =>
  Layer.effect(
    BuildHistoryStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const maxInMemoryHistory = options.maxInMemoryHistory ?? DEFAULT_MAX_IN_MEMORY_HISTORY;
      const historyDir = path.dirname(options.historyPath);

      const load = Effect.gen(function* () {
        const raw = yield* fs.readFileString(options.historyPath).pipe(
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed(""),
          ),
          Effect.mapError(
            (cause) =>
              new BuildHistoryReadError({
                historyPath: options.historyPath,
                cause,
              }),
          ),
        );

        let nextId = 1;
        let skippedCorruptLines = 0;
        const entries: Array<BuildHistoryEntry> = [];
        const lines = raw.split(/\r?\n/);

        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index]!.trim();
          if (line.length === 0) continue;
          const decoded = yield* decodeHistoryLine(line).pipe(
            Effect.map((entry) => ({ ok: true as const, entry })),
            Effect.orElseSucceed(() => ({ ok: false as const })),
          );
          if (!decoded.ok) {
            skippedCorruptLines += 1;
            yield* Effect.logWarning("Skipping corrupt build history line.", {
              historyPath: options.historyPath,
              lineNumber: index + 1,
            });
            continue;
          }
          nextId = Math.max(nextId, decoded.entry.id + 1);
          entries.push(decoded.entry);
          if (entries.length > maxInMemoryHistory) {
            entries.shift();
          }
        }

        return {
          nextId,
          entries,
          skippedCorruptLines,
        } satisfies LoadedBuildHistory;
      }).pipe(Effect.withSpan("BuildHistoryStore.load"));

      const append: BuildHistoryStore["Service"]["append"] = Effect.fn("BuildHistoryStore.append")(
        function* (entry) {
          const serialized = yield* encodeHistoryLine(entry);
          yield* fs.makeDirectory(historyDir, { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(options.historyPath, `${serialized}\n`, {
            flag: "a",
            mode: 0o600,
          });
        },
        Effect.mapError(
          (cause) =>
            new BuildHistoryWriteError({
              historyPath: options.historyPath,
              cause,
            }),
        ),
      );

      return BuildHistoryStore.of({ load, append });
    }),
  );

export const makeMemoryHistoryStore = (initial: ReadonlyArray<BuildHistoryEntry> = []) => {
  const entries: Array<BuildHistoryEntry> = [...initial];
  const service = BuildHistoryStore.of({
    load: Effect.sync(() => {
      let nextId = 1;
      for (const entry of entries) {
        nextId = Math.max(nextId, entry.id + 1);
      }
      return {
        nextId,
        entries: [...entries],
        skippedCorruptLines: 0,
      };
    }),
    append: Effect.fn("BuildHistoryStore.append")((entry) =>
      Effect.sync(() => {
        entries.push(entry);
      }),
    ),
  });
  return {
    service,
    layer: Layer.succeed(BuildHistoryStore, service),
    entries,
  };
};
