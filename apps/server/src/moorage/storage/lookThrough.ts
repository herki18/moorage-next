import { StorageError, StorageRefusal } from "@t3tools/contracts/moorageStorage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { spawnWorker } from "../../vcs/worktreeRemoval.ts";
import { lines, readGit } from "./gitWork.ts";
import type { MeasureInput, RemoveInput } from "./measureWorker.ts";
import { ownReaders, programsUsing } from "./openFiles.ts";
import {
  beginRemoval,
  clearNotes,
  endRemoval,
  holdWorktree,
  isActive,
  isHeldBy,
  isOfAnother,
  readRemovals,
  type Removal,
  resumeRemoval,
  settleRemoval,
} from "./removalNotes.ts";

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

const computer = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const user = yield* HostProcess.UserId;
  return platform === "win32" || user === undefined ? { platform } : { platform, user };
});

/** What is in each folder, as soon as it is known. */
export const inspectAll = (folders: ReadonlyArray<MeasureInput>, isUrgent: boolean) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const child = yield* spawnWorker([
        "__measure-folder",
        yield* encodeInput({ folders, isUrgent, ...(yield* computer) }),
      ]);
      yield* Effect.acquireRelease(
        Effect.sync(() => ownReaders.add(String(child.pid))),
        () => Effect.sync(() => ownReaders.delete(String(child.pid))),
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
  admin: string | null = null,
) {
  const seen = yield* inspectAll([{ folder, skip: [], known, admin }], true).pipe(Stream.runHead);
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

const refused = (...refusals: ReadonlyArray<StorageRefusal>) =>
  new StorageError({ reason: "refused", refusals });

const runStep = Effect.fn("storage.runStep")(function* (
  step: RemoveInput["step"],
  removal: Removal,
  agreed: Agreed | null,
) {
  const input: RemoveInput = {
    step,
    stateDir: (yield* ServerConfig.ServerConfig).stateDir,
    removal,
    server: process.pid,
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
    ...(yield* computer),
  };
  const obstacle = yield* Effect.gen(function* () {
    const child = yield* spawnWorker(["__remove-looked-at", yield* encodeInput(input)]);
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
    : refused(obstacle);
});

/** What a removal left in between ends here, whether it is told by this server or an earlier one. */
const settle = (stateDir: string, removal: Removal) =>
  Effect.try({ try: () => settleRemoval(stateDir, removal), catch: failed }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not settle a removal, it is tried again at the next start", {
        cause,
      }).pipe(Effect.as("later" as const)),
    ),
  );
const finishDeleting = Effect.fn("storage.finishDeleting")(function* (
  stateDir: string,
  removal: Removal,
) {
  yield* runStep("finish", removal, null).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not delete the rest of a folder", { cause })),
  );
  return yield* settle(stateDir, removal);
});

/**
 * Around everything that removes a folder. It is written down before anything happens to it, and
 * however `use` ends, the folder has its name afterwards or is gone.
 */
export const withRemoval = Effect.fn("storage.withRemoval")(function* <A, E, R>(
  folder: string,
  /** Where Git keeps what it knows, for a linked worktree. */
  admin: string | null,
  use: (removal: Removal) => Effect.Effect<A, E, R>,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const removal = yield* Effect.try({
        try: () => beginRemoval(stateDir, folder, admin),
        catch: failed,
      });
      const exit = yield* restore(
        Effect.gen(function* () {
          const isHeld = yield* Effect.try({ try: () => holdWorktree(removal), catch: failed });
          if (!isHeld) return yield* refused({ reason: "locked" });
          return yield* use(removal);
        }),
      ).pipe(Effect.exit);
      let settled = yield* settle(stateDir, removal);
      // While the server stops there is no time for this. The next one does it.
      if (settled === "deleting" && !Exit.hasInterrupts(exit))
        settled = yield* finishDeleting(stateDir, removal);
      endRemoval(removal);
      if (Exit.isSuccess(exit) && settled !== "done")
        return yield* failed("not all of it could be deleted");
      return yield* exit;
    }),
  );
});

/**
 * The only way anything goes. Whoever removes looks at everything once more, with the same code as
 * the question: in its place, and again once nobody can reach it by its name. `null` stands for a
 * folder with builds.
 */
export const removeLookedAt = Effect.fn("storage.removeLookedAt")(function* <E = never, R = never>(
  removal: Removal,
  agreed: Agreed | null,
  options: {
    readonly looksAtVariables: boolean;
    /** Asked last of all, for what nobody looks at: false gives the folder its name back. */
    readonly isStillWanted?: Effect.Effect<boolean, E, R>;
  },
) {
  yield* runStep("move", removal, agreed);
  // By now a program can have started in it, which shows with the new name, or knows the old one.
  const programs = yield* programsUsing([removal.folder, removal.aside], options);
  if (programs === null) return yield* refused({ reason: "unclear" });
  const names = [...new Set([...programs.values()].flatMap((one) => [...one]))].toSorted();
  if (names.length > 0)
    return yield* refused({ reason: "program", count: names.length, names: names.slice(0, 5) });
  if (removal.admin !== null && !isHeldBy(removal.admin, removal.id))
    return yield* new StorageError({ reason: "changed" });
  if (options.isStillWanted !== undefined && !(yield* options.isStillWanted))
    return yield* new StorageError({ reason: "changed" });
  yield* runStep("delete", removal, agreed);
});

/**
 * Gives folders their names back that an earlier server was removing, also those that had to wait
 * for their disk or their place. Deleting what was decided can take long, and goes on in the scope.
 * Returns those that another server is still at.
 */
export const settleRemovals = Effect.fn("storage.settleRemovals")(function* (scope: Scope.Scope) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return yield* Effect.filter(readRemovals(stateDir), (removal) =>
    Effect.gen(function* () {
      if (isActive(removal)) return false;
      const settled = yield* settle(stateDir, removal);
      if (settled === "deleting") {
        resumeRemoval(removal);
        yield* finishDeleting(stateDir, removal).pipe(
          Effect.ensuring(Effect.sync(() => endRemoval(removal))),
          Effect.forkIn(scope),
        );
      } else if (settled !== "done")
        yield* Effect.logWarning("A folder could not get its name back yet", {
          folder: removal.folder,
          now: removal.aside,
        });
      return settled === "later" && isOfAnother(removal);
    }),
  );
});

/** Before anything else looks for a folder. */
export const layerSettled = Layer.effectDiscard(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const scope = yield* Effect.scope;
    const waiting = yield* settleRemovals(scope).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not look for removals that were cut off", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
    yield* Effect.try({ try: () => clearNotes(stateDir), catch: failed }).pipe(Effect.ignore);
    if (waiting.length === 0) return;
    // One that still stops ends its own. This is for when it can't.
    yield* Effect.sleep("5 seconds").pipe(
      Effect.andThen(settleRemovals(scope)),
      Effect.repeat({ until: (others) => others.length === 0 }),
      Effect.forkScoped,
    );
  }),
);
