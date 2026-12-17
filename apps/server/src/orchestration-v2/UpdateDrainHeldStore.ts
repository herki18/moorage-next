import { RunId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const UPDATE_DRAIN_HELD_MARKER_FILE = "update-drain-held.json";

const DrainHeldMarker = Schema.Struct({
  runIds: Schema.Array(RunId),
  createdAt: Schema.String,
});

const decodeDrainHeldMarker = Schema.decodeUnknownEffect(Schema.fromJsonString(DrainHeldMarker));
const encodeDrainHeldMarker = Schema.encodeSync(Schema.fromJsonString(DrainHeldMarker));

/**
 * Persists run IDs held by a server update drain so startup recovery auto-starts them
 * on the new version instead of leaving them manually held (`queueHeld: true`).
 */
export class UpdateDrainHeldStore extends Context.Service<
  UpdateDrainHeldStore,
  {
    readonly read: Effect.Effect<ReadonlySet<RunId>>;
    readonly write: (runIds: ReadonlyArray<RunId>) => Effect.Effect<void>;
    readonly clear: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/UpdateDrainHeldStore") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const markerPath = path.join(config.baseDir, "runtime", UPDATE_DRAIN_HELD_MARKER_FILE);

  const read = Effect.fn("UpdateDrainHeldStore.read")(function* () {
    const raw = yield* fs.readFileString(markerPath).pipe(Effect.option);
    if (raw._tag === "None") return new Set<RunId>();
    const decoded = yield* decodeDrainHeldMarker(raw.value).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Ignoring unreadable update drain marker", { markerPath, cause }).pipe(
          Effect.as(null),
        ),
      ),
    );
    return new Set<RunId>(decoded?.runIds ?? []);
  });

  const write = Effect.fn("UpdateDrainHeldStore.write")(function* (runIds: ReadonlyArray<RunId>) {
    const unique = Array.from(new Set(runIds));
    if (unique.length === 0) {
      yield* clear();
      return;
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const body = encodeDrainHeldMarker({ runIds: unique, createdAt: now });
    yield* fs.makeDirectory(path.dirname(markerPath), { recursive: true }).pipe(
      Effect.andThen(writeFileStringAtomically({ filePath: markerPath, contents: body })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to persist update drain marker", { markerPath, cause }),
      ),
    );
  });

  const clear = Effect.fn("UpdateDrainHeldStore.clear")(function* () {
    yield* fs
      .remove(markerPath, { force: true })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to remove update drain marker", { markerPath, cause }),
        ),
      );
  });

  return UpdateDrainHeldStore.of({
    read: read(),
    write,
    clear: clear(),
  });
});

export const layer = Layer.effect(UpdateDrainHeldStore, make);

export const layerMemory = (initial: ReadonlyArray<RunId> = []) =>
  Layer.effect(
    UpdateDrainHeldStore,
    Effect.gen(function* () {
      const ref = yield* Ref.make<ReadonlySet<RunId>>(new Set(initial));
      return UpdateDrainHeldStore.of({
        read: Ref.get(ref),
        write: Effect.fn("UpdateDrainHeldStore.write")((runIds: ReadonlyArray<RunId>) =>
          Ref.set(ref, new Set(runIds)),
        ),
        clear: Ref.set(ref, new Set()),
      });
    }),
  );
