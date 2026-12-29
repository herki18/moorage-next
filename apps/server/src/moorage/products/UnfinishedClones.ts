// oxlint-disable-next-line effecttsgo/node-builtin-import -- only `rmdir` refuses a folder with something in it.
import * as NodeFS from "node:fs";

import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { type CheckoutFailure, CheckoutSetupRequest } from "@t3tools/contracts/moorageCheckout";
import {
  SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts/sourceControl";
import { isWindowsRenameLock, writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { sameRepository } from "./checkout.ts";

const FILE_NAME = "moorage-unfinished-clones.json";

/** Beside a download that Git finished. It says what was asked for. */
const WHOLE_MARK = ".moorage-whole";
/** Half a minute: whoever looks through a large clone takes longer than one saved file. */
const MOVE_RETRIES = 60;
const MOVE_RETRY_DELAY = "500 millis";

/** What a download is for: another one can't stand in for it. */
const Wanted = Schema.Struct({
  /** Without a password or token. */
  remoteUrl: Schema.String,
  branch: Schema.optionalKey(Schema.String),
});
type Wanted = typeof Wanted.Type;
const encodeWanted = Schema.encodeEffect(Schema.fromJsonString(Wanted));
const decodeWanted = Schema.decodeEffect(Schema.fromJsonString(Wanted));

/**
 * What a clone needs to be tried again by a server that has forgotten it. Its address is the one
 * without a password or token, so another try then asks Git's own sign-in.
 */
export const UnfinishedClone = Schema.Struct({
  projectId: ProjectId,
  remoteUrl: TrimmedNonEmptyString,
  destinationPath: TrimmedNonEmptyString,
  repository: Schema.NullOr(SourceControlRepositoryInfo),
  protocol: SourceControlCloneProtocol,
  subdirectory: Schema.NullOr(Schema.String),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  setup: Schema.optionalKey(CheckoutSetupRequest),
  startedAt: IsoDateTime,
});
export type UnfinishedClone = typeof UnfinishedClone.Type;

const FileContents = Schema.fromJsonString(Schema.Array(UnfinishedClone));
const decode = Schema.decodeEffect(FileContents);
const encode = Schema.encodeEffect(FileContents);

/** Null once the folder is gone, otherwise why the system refused: it does with anything in it. */
function removeEmpty(folder: string) {
  try {
    NodeFS.rmdirSync(folder);
    return null;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code ?? "unknown";
  }
}

/**
 * The clones this server has not finished, kept over a restart. Git clones beside the destination
 * and not into it: a clone that outlives a crash empties its folder when it fails, which somebody
 * may work in by then. So whatever is in the destination is somebody's, and stays.
 */
export class UnfinishedClones extends Context.Service<
  UnfinishedClones,
  {
    /** Those a former run of the server left behind. */
    readonly left: Effect.Effect<ReadonlyArray<UnfinishedClone>>;
    readonly keep: (clone: UnfinishedClone) => Effect.Effect<void>;
    readonly forget: (projectId: ProjectId) => Effect.Effect<void>;
    /** A new place for Git to clone into. */
    readonly begin: (destination: string) => Effect.Effect<string, SourceControlRepositoryError>;
    /**
     * The finished clone of an earlier try that found no way into its destination, or null. Clears
     * what else is left beside it.
     */
    readonly whole: (destination: string, wanted: Wanted) => Effect.Effect<string | null>;
    /**
     * Puts the finished clone in its destination, which must still be empty. A `branch` that was
     * asked for becomes its default one, which new threads start from and pull requests go to.
     * When it fails the clone is whole and stays, for `whole` or `clear`.
     */
    readonly finish: (
      clone: string,
      destination: string,
      wanted: Wanted,
    ) => Effect.Effect<void, SourceControlRepositoryError>;
    /** Removes what clones for this destination left beside it. */
    readonly clear: (
      destination: string,
      options?: { readonly keepsWhole: boolean },
    ) => Effect.Effect<void>;
    /**
     * Whether the code is in the destination already, by hand or by a clone that ended just before
     * its server did. Fails when something else is in it.
     */
    readonly isThere: (
      destination: string,
      remoteUrl: string,
    ) => Effect.Effect<boolean, SourceControlRepositoryError>;
  }
>()("t3/moorage/products/UnfinishedClones") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const filePath = path.join(config.stateDir, FILE_NAME);

  const stored = yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decode),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed<ReadonlyArray<UnfinishedClone>>([]),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read which clones were not finished", { cause }).pipe(
        Effect.as<ReadonlyArray<UnfinishedClone>>([]),
      ),
    ),
  );
  const clones = yield* SynchronizedRef.make(stored);

  // A clone goes on without its record; only a restart in the middle of it would then lose it.
  const change = (
    update: (current: ReadonlyArray<UnfinishedClone>) => ReadonlyArray<UnfinishedClone>,
  ) =>
    SynchronizedRef.updateEffect(clones, (current) => {
      const next = update(current);
      if (next.length === 0 && current.length === 0) return Effect.succeed(current);
      return encode(next).pipe(
        Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
        Effect.provide(context),
        Effect.catch((cause) =>
          Effect.logWarning("Could not write which clones are not finished", { cause }),
        ),
        Effect.as(next),
      );
    });

  const failed = (detail: string, cause?: unknown, reason?: CheckoutFailure) =>
    new SourceControlRepositoryError({
      operation: "cloneRepository",
      provider: SourceControlProviderKind.make("unknown"),
      detail,
      ...(reason === undefined ? {} : { reason }),
      ...(cause === undefined ? {} : { cause }),
    });
  const refuse = (detail: string, cause?: unknown) => failed(detail, cause, "destination-taken");
  const besides = (destination: string) => `.${path.basename(destination)}.moorage-clone-`;
  const namesIn = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed<ReadonlyArray<string>>([]),
      ),
      Effect.mapError((cause) => refuse(`The folder ${folder} could not be read.`, cause)),
    );

  const begin: UnfinishedClones["Service"]["begin"] = Effect.fn("UnfinishedClones.begin")(
    function* (destination) {
      const beside = yield* fileSystem
        .makeTempDirectory({
          directory: path.dirname(destination),
          prefix: besides(destination),
        })
        .pipe(
          Effect.mapError((cause) =>
            refuse(`Could not write to ${path.dirname(destination)}.`, cause),
          ),
        );
      // Inside it, since a temporary folder is closed to others and a clone is not.
      return path.join(beside, path.basename(destination));
    },
  );

  /** Everything beside a destination that is there for it. */
  const leftBeside = (destination: string) => {
    const parent = path.dirname(destination);
    return fileSystem.readDirectory(parent).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((names) =>
        names
          .filter((name) => name.startsWith(besides(destination)))
          .map((name) => path.join(parent, name)),
      ),
    );
  };
  /** What the finished clone in it was for, or null while Git has not finished it. */
  const wantedOf = (beside: string, destination: string) =>
    fileSystem.exists(path.join(beside, path.basename(destination), ".git")).pipe(
      Effect.flatMap((isThere) =>
        isThere
          ? Effect.flatMap(fileSystem.readFileString(path.join(beside, WHOLE_MARK)), decodeWanted)
          : Effect.succeed(null),
      ),
      Effect.orElseSucceed(() => null),
    );
  const remove = (beside: string) =>
    // The mark goes first: a clone of which only a part could be deleted isn't whole.
    fileSystem.remove(path.join(beside, WHOLE_MARK), { force: true }).pipe(
      Effect.andThen(fileSystem.remove(beside, { recursive: true, force: true })),
      // Git may still be closing its files.
      Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 5 }),
      Effect.ignore,
    );

  const whole: UnfinishedClones["Service"]["whole"] = Effect.fn("UnfinishedClones.whole")(
    function* (destination, { remoteUrl, branch }) {
      let found: string | null = null;
      for (const beside of yield* leftBeside(destination)) {
        const wanted = yield* wantedOf(beside, destination);
        if (found === null && wanted?.remoteUrl === remoteUrl && wanted.branch === branch)
          found = path.join(beside, path.basename(destination));
        else yield* remove(beside);
      }
      return found;
    },
  );

  const notMoved = (destination: string, error: PlatformError.PlatformError) => {
    const { message } = (error.reason.cause as Error | undefined) ?? error;
    const why =
      platform === "win32" && isWindowsRenameLock(error)
        ? `Windows did not let it move to ${destination}. Another program, such as a virus scanner, may still have one of its files open`
        : `it could not be moved to ${destination}`;
    return failed(
      `The code is downloaded, but ${why} (${message}). The download is kept: try again, and only this last step is repeated.`,
      error,
    );
  };

  const finish: UnfinishedClones["Service"]["finish"] = Effect.fn("UnfinishedClones.finish")(
    function* (clone, destination, wanted) {
      const { branch } = wanted;
      yield* encodeWanted(wanted).pipe(
        Effect.flatMap((text) =>
          fileSystem.writeFileString(path.join(path.dirname(clone), WHOLE_MARK), text),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not note that a clone is whole", { cause }),
        ),
      );
      const configure = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "UnfinishedClones.finish", cwd: clone, args });
      if (branch !== undefined)
        yield* configure(["remote", "set-head", "origin", "--", branch]).pipe(
          // Else the next look at the remote puts the repository's own default back.
          Effect.andThen(configure(["config", "remote.origin.followRemoteHEAD", "never"])),
          // A tag was asked for, which can't be one.
          Effect.ignore,
        );
      const move = fileSystem.rename(clone, destination);
      const taken = (cause: unknown) =>
        refuse(
          `The code is downloaded, but ${destination} has other files in it by now. Move them away and try again: the download is kept.`,
          cause,
        );
      /** Takes the empty folder away, and fails as the move did where that could not be told. */
      const makeRoom = Effect.fnUntraced(function* (error: PlatformError.PlatformError) {
        const names = yield* namesIn(destination).pipe(Effect.option);
        if (Option.isNone(names)) {
          const info = yield* fileSystem.stat(destination).pipe(Effect.option);
          return yield* Option.isSome(info) && info.value.type !== "Directory"
            ? taken(error)
            : error;
        }
        if (names.value.length > 0) return yield* taken(error);
        const refusal = removeEmpty(destination);
        if (refusal === null || refusal === "ENOENT") return;
        // Somebody put something there since.
        return yield* ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(refusal) ? taken(error) : error;
      });
      yield* move.pipe(
        // Only POSIX puts a folder in the place of an empty one. One with files in it stays.
        Effect.catch((error) =>
          Effect.andThen(
            makeRoom(error),
            move.pipe(
              // The project keeps its folder, also while this waits.
              Effect.tapError(() =>
                Effect.ignore(fileSystem.makeDirectory(destination, { recursive: true })),
              ),
            ),
          ),
        ),
        // A list of branches read while the clone ran saw an empty folder.
        Effect.andThen(git.invalidateRefs(destination)),
        // Cancel and the server's end only come between two tries.
        Effect.uninterruptible,
        Effect.retry({
          times: MOVE_RETRIES,
          schedule: Schedule.spaced(MOVE_RETRY_DELAY),
          while: (error) =>
            platform === "win32" && error._tag === "PlatformError" && isWindowsRenameLock(error),
        }),
        Effect.catchTags({ PlatformError: (error) => Effect.fail(notMoved(destination, error)) }),
      );
    },
  );

  const clear: UnfinishedClones["Service"]["clear"] = Effect.fn("UnfinishedClones.clear")(
    function* (destination, options) {
      for (const beside of yield* leftBeside(destination))
        if (options?.keepsWhole !== true || (yield* wantedOf(beside, destination)) === null)
          yield* remove(beside);
    },
  );

  const isThere: UnfinishedClones["Service"]["isThere"] = Effect.fn("UnfinishedClones.isThere")(
    function* (destination, remoteUrl) {
      const names = yield* namesIn(destination);
      if (names.length === 0) return false;
      const read = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "UnfinishedClones.isThere", cwd: destination, args }).pipe(
          Effect.map(({ stdout }) => stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
      if (
        names.includes(".git") &&
        (yield* read(["rev-parse", "--verify", "HEAD^{commit}"])) !== "" &&
        sameRepository(yield* read(["remote", "get-url", "origin"]), remoteUrl)
      )
        return true;
      return yield* refuse(
        `${destination} has files in it that are not from the clone. Move them away and try again.`,
      );
    },
  );

  const keep = Effect.fn("UnfinishedClones.keep")((clone: UnfinishedClone) =>
    change((all) => [...all.filter((other) => other.projectId !== clone.projectId), clone]),
  );
  const forget = Effect.fn("UnfinishedClones.forget")((projectId: ProjectId) =>
    change((all) => all.filter((clone) => clone.projectId !== projectId)),
  );

  return UnfinishedClones.of({
    left: SynchronizedRef.get(clones),
    keep,
    forget,
    begin,
    whole,
    finish,
    clear,
    isThere,
  });
});

export const layer = Layer.effect(UnfinishedClones, make);
