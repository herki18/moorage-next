import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { CheckoutSetupRequest } from "@t3tools/contracts/moorageCheckout";
import {
  SourceControlCloneProtocol,
  SourceControlRepositoryInfo,
} from "@t3tools/contracts/sourceControl";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const FILE_NAME = "moorage-unfinished-clones.json";

/** What a clone needs to be tried again by a server that has forgotten it. */
export const UnfinishedClone = Schema.Struct({
  projectId: ProjectId,
  remoteUrl: TrimmedNonEmptyString,
  cloneUrl: TrimmedNonEmptyString,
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

/** An address with a password in it stays in memory; trying again then asks Git's own sign-in. */
const holdsPassword = (url: string) => URL.canParse(url) && new URL(url).password !== "";

/**
 * The clones this server has not finished, kept in a file. A clone lives in the memory of the
 * server that runs it, so a restart would leave its project an empty folder, and a thread that
 * waits for the code nothing to wait for.
 */
export class UnfinishedClones extends Context.Service<
  UnfinishedClones,
  {
    /** Those a former run of the server left behind, less the ones whose code is there after all. */
    readonly left: Effect.Effect<ReadonlyArray<UnfinishedClone>>;
    readonly keep: (clone: UnfinishedClone) => Effect.Effect<void>;
    readonly forget: (projectId: ProjectId) => Effect.Effect<void>;
    /**
     * Whether the folder holds a checkout that is complete, whoever made it. A clone is then done,
     * and must not be thrown away for another try.
     */
    readonly isComplete: (folder: string) => Effect.Effect<boolean>;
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

  const isComplete: UnfinishedClones["Service"]["isComplete"] = Effect.fn(
    "UnfinishedClones.isComplete",
  )(
    function* (folder) {
      const dotGit = path.join(folder, ".git");
      // Git writes the index last, through a lock that a killed clone leaves behind.
      if (!(yield* fileSystem.exists(path.join(dotGit, "index")))) return false;
      if (yield* fileSystem.exists(path.join(dotGit, "index.lock"))) return false;
      const head = yield* git.execute({
        operation: "UnfinishedClones.isComplete",
        cwd: folder,
        args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        allowNonZeroExit: true,
      });
      return head.exitCode === 0;
    },
    Effect.orElseSucceed(() => false),
  );

  const keep = Effect.fn("UnfinishedClones.keep")((clone: UnfinishedClone) =>
    change((all) => [
      ...all.filter((other) => other.projectId !== clone.projectId),
      holdsPassword(clone.cloneUrl) ? { ...clone, cloneUrl: clone.remoteUrl } : clone,
    ]),
  );
  const forget = Effect.fn("UnfinishedClones.forget")((projectId: ProjectId) =>
    change((all) => all.filter((clone) => clone.projectId !== projectId)),
  );

  return UnfinishedClones.of({
    left: Effect.gen(function* () {
      const done = yield* Effect.filter(yield* SynchronizedRef.get(clones), (clone) =>
        isComplete(clone.destinationPath),
      );
      if (done.length > 0) yield* change((all) => all.filter((clone) => !done.includes(clone)));
      return yield* SynchronizedRef.get(clones);
    }),
    keep,
    forget,
    isComplete,
  });
});

export const layer = Layer.effect(UnfinishedClones, make);
