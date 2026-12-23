import { StorageError, StorageRefusal } from "@t3tools/contracts/moorageStorage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { spawnWorker } from "../../vcs/worktreeRemoval.ts";
import { lines, readGit } from "./gitWork.ts";
import type { MeasureInput, RemoveInput } from "./measureWorker.ts";

export const Inspected = Schema.Struct({
  bytes: Schema.Number,
  shared: Schema.Number,
  files: Schema.Number,
  isUpTo: Schema.Boolean,
  builds: Schema.Array(
    Schema.Struct({
      folder: Schema.String,
      bytes: Schema.Number,
      digest: Schema.String,
      repository: Schema.NullOr(Schema.String),
      stays: Schema.NullOr(Schema.Literals(["read-only", "unclear"])),
      within: Schema.Array(Schema.String),
    }),
  ),
  newest: Schema.Number,
  repositoryCount: Schema.Number,
  repositories: Schema.Array(Schema.String),
  readOnly: Schema.Array(Schema.String),
  isWhole: Schema.Boolean,
  digest: Schema.String,
});
export type Inspected = typeof Inspected.Type;
export type FoundBuild = Inspected["builds"][number];

const decodeMeasured = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ measured: Schema.NullOr(Inspected), problem: Schema.String }),
  ),
);
const decodeObstacle = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Union([StorageRefusal, Schema.Struct({ reason: Schema.Literal("changed") })]),
    ),
  ),
);
const encodeInput = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const failed = (cause: unknown) => new StorageError({ reason: "failed", cause });
const isStorageError = Schema.is(StorageError);
const isCausedByOne = Schema.is(Schema.Struct({ cause: StorageError }));
/** What a removal through Git failed with is the cause of what Git says. */
export const mapFailure = Effect.mapError((cause: unknown) =>
  isStorageError(cause) ? cause : isCausedByOne(cause) ? cause.cause : failed(cause),
);

/** What is in each folder, as soon as it is known. */
export const inspectAll = (folders: ReadonlyArray<MeasureInput>, isUrgent: boolean) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const child = yield* spawnWorker(
        "__measure-folder",
        yield* encodeInput({ folders, platform, isUrgent }),
      );
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line !== ""),
        Stream.mapEffect((line) => decodeMeasured(line)),
      );
    }),
  ).pipe(Stream.mapError(failed));

/** Looks at everything in a folder as it is at this moment. Nothing is left out. */
export const inspect = Effect.fn("storage.inspect")(function* (
  folder: string,
  known: MeasureInput["known"],
) {
  const seen = yield* inspectAll([{ folder, skip: [], known }], true).pipe(Stream.runHead);
  if (Option.isNone(seen) || seen.value.measured === null)
    return yield* failed(Option.getOrUndefined(seen)?.problem ?? "ended without an answer");
  return seen.value.measured;
});

/** Those of the builds found that no repository around them has files of, and that Git leaves out. */
export const confirmBuilds = Effect.fn("storage.confirmBuilds")(function* (
  root: string,
  builds: ReadonlyArray<FoundBuild>,
) {
  const path = yield* Path.Path;
  return yield* Effect.filter(
    builds,
    ({ folder, within }) =>
      Effect.gen(function* () {
        const place = path.join(root, folder);
        const parent = path.dirname(place);
        // Asked from the folder it is in: a repository in an ignored folder has its own answer.
        const { exitCode } = yield* readGit(
          parent,
          ["check-ignore", "-q", "--", path.basename(place)],
          { allowNonZeroExit: true },
        );
        if (exitCode !== 0) return false;
        for (const repository of within) {
          const from = path.join(root, repository);
          const { stdout } = yield* readGit(from, [
            "--literal-pathspecs",
            "ls-files",
            "-z",
            "--",
            path.relative(from, place),
          ]);
          if (lines(stdout).length > 0) return false;
        }
        return within.length > 0;
      }).pipe(Effect.orElseSucceed(() => false)),
    { concurrency: 8 },
  );
});

/** What was looked at, and what of it may differ when it goes. */
export interface Agreed {
  readonly known: MeasureInput["known"];
  readonly seen: Inspected;
  /** Builds the question named. */
  readonly builds: ReadonlyArray<FoundBuild>;
}

/**
 * The only way anything goes. Whoever removes looks at everything once more, with the same code
 * as the question, and leaves the folder as it was when there is a repository in it or when it
 * isn't what was agreed to. `null` stands for a folder with builds.
 */
export const removeLookedAt = Effect.fn("storage.removeLookedAt")(function* (
  folder: string,
  agreed: Agreed | null,
) {
  const input: RemoveInput = {
    folder,
    known: agreed?.known ?? [],
    agreed:
      agreed === null
        ? null
        : {
            digest: agreed.seen.digest,
            builds: Object.fromEntries(
              agreed.seen.builds.map((build) => [
                build.folder,
                agreed.builds.includes(build) ? null : build.digest,
              ]),
            ),
          },
    platform: yield* HostProcess.Platform,
  };
  const obstacle = yield* Effect.gen(function* () {
    const child = yield* spawnWorker("__remove-looked-at", yield* encodeInput(input));
    const [line, problem] = yield* Effect.forEach(
      [child.stdout, child.stderr],
      (output) => output.pipe(Stream.decodeText(), Stream.mkString),
      { concurrency: 2 },
    );
    if (!line) return yield* failed(problem?.slice(-2000) || "ended without an answer");
    return yield* decodeObstacle(line);
  }).pipe(Effect.scoped, mapFailure);
  if (obstacle === null) return;
  return yield* obstacle.reason === "changed"
    ? new StorageError({ reason: "changed" })
    : new StorageError({ reason: "refused", refusals: [obstacle] });
});
