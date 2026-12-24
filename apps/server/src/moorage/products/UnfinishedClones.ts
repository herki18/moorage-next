import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { CheckoutSetupRequest } from "@t3tools/contracts/moorageCheckout";
import {
  SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts/sourceControl";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { sameRepository } from "./checkout.ts";

const FILE_NAME = "moorage-unfinished-clones.json";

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
     * Puts the finished clone in its destination, which must still be empty. A `branch` that was
     * asked for becomes its default one, which new threads start from and pull requests go to.
     */
    readonly finish: (
      clone: string,
      destination: string,
      branch: string | undefined,
    ) => Effect.Effect<void, SourceControlRepositoryError>;
    /** Removes what clones for this destination left beside it. */
    readonly clear: (destination: string) => Effect.Effect<void>;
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

  const refuse = (detail: string, cause?: unknown) =>
    new SourceControlRepositoryError({
      operation: "cloneRepository",
      provider: SourceControlProviderKind.make("unknown"),
      detail,
      reason: "destination-taken",
      ...(cause === undefined ? {} : { cause }),
    });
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

  const finish: UnfinishedClones["Service"]["finish"] = Effect.fn("UnfinishedClones.finish")(
    function* (clone, destination, branch) {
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
      yield* move.pipe(
        // Only POSIX puts a folder in the place of an empty one. One with files in it stays.
        Effect.catch((error) =>
          Effect.flatMap(namesIn(destination), (names) =>
            names.length === 0
              ? fileSystem
                  .remove(destination, { recursive: true, force: true })
                  .pipe(Effect.andThen(move))
              : Effect.fail(error),
          ),
        ),
        Effect.mapError((cause) =>
          refuse(`The code was cloned, but ${destination} has other files in it by now.`, cause),
        ),
      );
      // A list of branches read while the clone ran saw an empty folder.
      yield* git.invalidateRefs(destination);
    },
  );

  const clear: UnfinishedClones["Service"]["clear"] = Effect.fn("UnfinishedClones.clear")(
    function* (destination) {
      const parent = path.dirname(destination);
      const names = yield* fileSystem
        .readDirectory(parent)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of names) {
        if (!name.startsWith(besides(destination))) continue;
        // Git may still be closing its files.
        yield* fileSystem
          .remove(path.join(parent, name), { recursive: true, force: true })
          .pipe(Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 5 }), Effect.ignore);
      }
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
    finish,
    clear,
    isThere,
  });
});

export const layer = Layer.effect(UnfinishedClones, make);
