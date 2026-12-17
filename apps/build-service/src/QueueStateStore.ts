import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  QueueModeSchema,
  normalizeQueueReason,
  type QueueMode,
} from "@t3tools/build-service-client/protocol";

export interface PersistedQueueState {
  readonly mode: QueueMode;
  readonly reason: string | undefined;
  readonly changedAt: number | undefined;
}

const DEFAULT_QUEUE_STATE: PersistedQueueState = {
  mode: "running",
  reason: undefined,
  changedAt: undefined,
};

const QueueStateFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  mode: QueueModeSchema,
  reason: Schema.optionalKey(Schema.String),
  changedAt: Schema.optionalKey(Schema.Finite),
});

const QueueStateFileJson = Schema.fromJsonString(QueueStateFileSchema);
const decodeQueueStateFile = Schema.decodeUnknownEffect(QueueStateFileJson);
const encodeQueueStateFile = Schema.encodeEffect(QueueStateFileJson);

export class QueueStateReadError extends Schema.TaggedError<QueueStateReadError>()(
  "QueueStateReadError",
  {
    statePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read build queue state at ${this.statePath}.`;
  }
}

export class QueueStateWriteError extends Schema.TaggedError<QueueStateWriteError>()(
  "QueueStateWriteError",
  {
    statePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to write build queue state at ${this.statePath}.`;
  }
}

export class QueueStateStore extends Context.Service<
  QueueStateStore,
  {
    readonly load: Effect.Effect<PersistedQueueState, QueueStateReadError>;
    readonly save: (state: PersistedQueueState) => Effect.Effect<void, QueueStateWriteError>;
  }
>()("@t3tools/build-service/QueueStateStore") {}

const normalizeLoadedState = (state: {
  readonly mode: QueueMode;
  readonly reason?: string | undefined;
  readonly changedAt?: number | undefined;
}): PersistedQueueState => {
  // Nothing survives a service restart to drain; a persisted drain resumes as paused.
  const mode: QueueMode = state.mode === "draining" ? "paused" : state.mode;
  const reason = mode === "paused" ? normalizeQueueReason(state.reason) : undefined;
  return {
    mode,
    reason,
    changedAt: state.changedAt,
  };
};

export const layerFile = (options: { readonly statePath: string }) =>
  Layer.effect(
    QueueStateStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.dirname(options.statePath);
      let tempSequence = 0;

      const load = Effect.gen(function* () {
        const raw = yield* fs.readFileString(options.statePath).pipe(
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed(""),
          ),
          Effect.mapError(
            (cause) =>
              new QueueStateReadError({
                statePath: options.statePath,
                cause,
              }),
          ),
        );

        if (raw.trim().length === 0) {
          return DEFAULT_QUEUE_STATE;
        }

        const decoded = yield* decodeQueueStateFile(raw).pipe(
          Effect.map((file) => ({ ok: true as const, file })),
          Effect.orElseSucceed(() => ({ ok: false as const })),
        );

        if (!decoded.ok) {
          yield* Effect.logWarning("Ignoring corrupt build queue state file.", {
            statePath: options.statePath,
          });
          return DEFAULT_QUEUE_STATE;
        }

        return normalizeLoadedState(decoded.file);
      }).pipe(Effect.withSpan("QueueStateStore.load"));

      const save: QueueStateStore["Service"]["save"] = Effect.fn("QueueStateStore.save")(
        function* (state) {
          const serialized = yield* encodeQueueStateFile({
            version: 1,
            mode: state.mode,
            ...(state.reason !== undefined ? { reason: state.reason } : {}),
            ...(state.changedAt !== undefined ? { changedAt: state.changedAt } : {}),
          });
          yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
          tempSequence += 1;
          const tmpPath = `${options.statePath}.tmp.${process.pid}.${tempSequence}`;
          yield* fs.writeFileString(tmpPath, `${serialized}\n`, { mode: 0o600 }).pipe(
            Effect.andThen(fs.rename(tmpPath, options.statePath)),
            Effect.tapError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
          );
        },
        Effect.mapError(
          (cause) =>
            new QueueStateWriteError({
              statePath: options.statePath,
              cause,
            }),
        ),
      );

      return QueueStateStore.of({ load, save });
    }),
  );

export const makeMemoryQueueStateStore = (initial?: Partial<PersistedQueueState>) => {
  let state: PersistedQueueState = initial?.mode
    ? normalizeLoadedState({
        mode: initial.mode,
        reason: initial.reason,
        changedAt: initial.changedAt,
      })
    : DEFAULT_QUEUE_STATE;

  const service = QueueStateStore.of({
    load: Effect.sync(() => ({ ...state })),
    save: Effect.fn("QueueStateStore.save")((next) =>
      Effect.sync(() => {
        state = { ...next };
      }),
    ),
  });

  return {
    service,
    layer: Layer.succeed(QueueStateStore, service),
    getState: () => state,
  };
};
