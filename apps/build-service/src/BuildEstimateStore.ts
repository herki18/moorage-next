import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const BYTES_PER_GIB = 1024 * 1024 * 1024;
export const MIN_ESTIMATE_BYTES = 256 * 1024 * 1024;
export const DEFAULT_ESTIMATE_BYTES = 4 * BYTES_PER_GIB;
// More than a no-change `dotnet build`, which prints the same as a full one.
const UNPROVEN_FIRST_ESTIMATE_BYTES = BYTES_PER_GIB;

const LearnedBuildEstimateSchema = Schema.Struct({
  bytes: Schema.Int,
  durationMs: Schema.Number,
  updatedAt: Schema.optionalKey(Schema.Number),
});

export type LearnedBuildEstimate = typeof LearnedBuildEstimateSchema.Type;

const EstimateFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  estimates: Schema.Record(Schema.String, LearnedBuildEstimateSchema),
});

const EstimateFileJson = Schema.fromJsonString(EstimateFileSchema);
const decodeEstimateFile = Schema.decodeUnknownEffect(EstimateFileJson);
const encodeEstimateFile = Schema.encodeEffect(EstimateFileJson);

export class BuildEstimateReadError extends Schema.TaggedError<BuildEstimateReadError>()(
  "BuildEstimateReadError",
  {
    estimatesPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read build memory estimates at ${this.estimatesPath}.`;
  }
}

export class BuildEstimateWriteError extends Schema.TaggedError<BuildEstimateWriteError>()(
  "BuildEstimateWriteError",
  {
    estimatesPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to write build memory estimates at ${this.estimatesPath}.`;
  }
}

export class BuildEstimateStore extends Context.Service<
  BuildEstimateStore,
  {
    readonly load: Effect.Effect<ReadonlyMap<string, LearnedBuildEstimate>, BuildEstimateReadError>;
    readonly save: (
      estimates: ReadonlyMap<string, LearnedBuildEstimate>,
    ) => Effect.Effect<void, BuildEstimateWriteError>;
  }
>()("@t3tools/build-service/BuildEstimateStore") {}

export const learnEstimate = (input: {
  readonly current: LearnedBuildEstimate | undefined;
  readonly defaultEstimateBytes: number;
  readonly measuredPeakBytes: number;
  readonly durationMs: number;
  readonly succeeded: boolean;
  /** Whether the run is known to have built something. Undefined when it can't be told. */
  readonly didFullWork: boolean | undefined;
  readonly now: number;
}): LearnedBuildEstimate | undefined => {
  const clampedPeak = Math.max(MIN_ESTIMATE_BYTES, Math.round(input.measuredPeakBytes));
  const durationMs = Math.max(0, input.durationMs);

  // A first run that only found nothing to do uses far less than the next full one. With no earlier
  // run to compare its length with, a low figure needs other proof, or stays above a no-change run.
  if (input.current === undefined) {
    if (clampedPeak > input.defaultEstimateBytes) {
      return { bytes: clampedPeak, durationMs, updatedAt: input.now };
    }
    if (!input.succeeded || input.didFullWork === false) return undefined;
    const floor = input.didFullWork ? 0 : UNPROVEN_FIRST_ESTIMATE_BYTES;
    return {
      bytes: Math.min(input.defaultEstimateBytes, Math.max(clampedPeak, floor)),
      durationMs,
      updatedAt: input.now,
    };
  }

  if (clampedPeak > input.current.bytes) {
    return {
      bytes: clampedPeak,
      durationMs: Math.max(durationMs, input.current.durationMs),
      updatedAt: input.now,
    };
  }

  if (
    input.succeeded &&
    clampedPeak < input.current.bytes &&
    durationMs >= input.current.durationMs / 2
  ) {
    return { bytes: clampedPeak, durationMs, updatedAt: input.now };
  }

  return input.current;
};

export const layerFile = (options: { readonly estimatesPath: string }) =>
  Layer.effect(
    BuildEstimateStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.dirname(options.estimatesPath);
      let tempSequence = 0;

      const load = Effect.gen(function* () {
        const raw = yield* fs.readFileString(options.estimatesPath).pipe(
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed(""),
          ),
          Effect.mapError(
            (cause) =>
              new BuildEstimateReadError({
                estimatesPath: options.estimatesPath,
                cause,
              }),
          ),
        );

        if (raw.trim().length === 0) {
          return new Map<string, LearnedBuildEstimate>();
        }

        const decoded = yield* decodeEstimateFile(raw).pipe(
          Effect.map((file) => ({ ok: true as const, file })),
          Effect.orElseSucceed(() => ({ ok: false as const })),
        );

        if (!decoded.ok) {
          yield* Effect.logWarning("Ignoring corrupt build memory estimates file.", {
            estimatesPath: options.estimatesPath,
          });
          return new Map<string, LearnedBuildEstimate>();
        }

        const loaded = new Map<string, LearnedBuildEstimate>();
        for (const [key, entry] of Object.entries(decoded.file.estimates)) {
          if (entry.bytes >= MIN_ESTIMATE_BYTES && entry.durationMs >= 0) {
            loaded.set(key, entry);
          }
        }
        return loaded;
      }).pipe(Effect.withSpan("BuildEstimateStore.load"));

      const save: BuildEstimateStore["Service"]["save"] = Effect.fn("BuildEstimateStore.save")(
        function* (estimates) {
          const record: Record<string, LearnedBuildEstimate> = {};
          for (const [key, entry] of estimates) {
            record[key] = entry;
          }
          const serialized = yield* encodeEstimateFile({
            version: 1,
            estimates: record,
          });
          yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
          tempSequence += 1;
          const tmpPath = `${options.estimatesPath}.tmp.${process.pid}.${tempSequence}`;
          yield* fs.writeFileString(tmpPath, `${serialized}\n`, { mode: 0o600 }).pipe(
            Effect.andThen(fs.rename(tmpPath, options.estimatesPath)),
            Effect.tapError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
          );
        },
        Effect.mapError(
          (cause) =>
            new BuildEstimateWriteError({
              estimatesPath: options.estimatesPath,
              cause,
            }),
        ),
      );

      return BuildEstimateStore.of({ load, save });
    }),
  );

export const makeMemoryEstimateStore = (
  initial: ReadonlyMap<string, LearnedBuildEstimate> = new Map(),
) => {
  const estimates = new Map<string, LearnedBuildEstimate>(initial);

  const service = BuildEstimateStore.of({
    load: Effect.sync(() => new Map(estimates)),
    save: Effect.fn("BuildEstimateStore.save")((next) =>
      Effect.sync(() => {
        estimates.clear();
        for (const [key, entry] of next) {
          estimates.set(key, entry);
        }
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(BuildEstimateStore, service),
    estimates,
  };
};
