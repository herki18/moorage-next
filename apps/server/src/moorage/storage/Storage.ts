// oxlint-disable-next-line effecttsgo/node-builtin-import -- IDs that say nothing, and the room on a disk.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above.
import * as NodeFSP from "node:fs/promises";

import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  type StorageAnswer,
  type StorageAskInput,
  type StorageDisk,
  type StorageEntry,
  StorageError,
  type StorageOverview,
  type StoragePageUpdate,
  type StorageRefusal,
  type StorageRemoveInput,
  type StorageSetFolderInput,
  StorageUnfinished,
} from "@t3tools/contracts/moorageStorage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isFilesystemRoot } from "../../worktreesDirectory.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import * as AgentFolder from "./AgentFolder.ts";
import { RUST_FOLDER_VARIABLES } from "./agentVariables.ts";
import { type FoundFolder, findFolders, readGitPlace } from "./findFolders.ts";
import { countLocalWork, readPushed } from "./gitWork.ts";
import { lookAt } from "./lookFolder.ts";
import {
  confirmBuilds,
  failed,
  inspect,
  Inspected,
  inspectAll,
  mapFailure,
  removeLookedAt,
  settleRemovals,
  withRemoval,
} from "./lookThrough.ts";
import { programsUsing } from "./openFiles.ts";
import { readAsides, readDamagedNotes, reasonOf, type Removal } from "./removalNotes.ts";
import {
  readStorageThreads,
  readTheseThreads,
  readThreadIds,
  type StorageThread,
} from "./storageThreads.ts";

const DAY_MS = 86_400_000;
/** How long a size counts, while somebody looks. */
const MEASURE_AGAIN_MS = DAY_MS;
/** The same for one that was used since. */
const MEASURE_USED_AGAIN_MS = 10 * 60_000;
/** One start of the worker for each folder would take longer than measuring a small one. */
const MEASURED_TOGETHER = 25;
/**
 * Where the disk has no parts that move. On one that does, a second reader makes both slower. With
 * node_modules that nobody had read, two took half the time of one, and other reads didn't notice.
 */
const MEASURED_AT_ONCE = 2;
/** How much of a round is lost at most when the server ends. */
const KEEP_AFTER_MS = 5_000;
const LOOK_AGAIN = Duration.minutes(5);
const CLEAR_INTERVAL = "1 hour";

const Measured = Schema.Struct({
  at: Schema.Number,
  ...Struct.pick(Inspected.fields, ["bytes", "shared", "isUpTo", "repositoryCount", "readOnly"]),
  /** Of all builds in it. */
  builds: Schema.Number,
  uncommitted: Schema.NullOr(Schema.Number),
  ignored: Schema.NullOr(Schema.Number),
  unpushed: Schema.NullOr(Schema.Number),
  unfinished: StorageUnfinished,
});
type Measured = typeof Measured.Type;
const MeasuredFile = Schema.fromJsonString(Schema.Record(Schema.String, Measured));
const decodeMeasured = Schema.decodeEffect(MeasuredFile);
const encodeMeasured = Schema.encodeEffect(MeasuredFile);

/**
 * Whether anything goes on the page or by a call. Off for this release, and the only place for it:
 * the page is told with each folder. What an earlier version began still ends well.
 */
export const CanRemove = Context.Reference<boolean>("t3/moorage/storage/CanRemove", {
  defaultValue: () => false,
});
/**
 * Whether temporary files of finished threads go by themselves, the one thing that does. It says
 * nothing about removing them on the page.
 */
const ClearsTemporaryFiles = Context.Reference<boolean>("t3/moorage/storage/ClearsTemporaryFiles", {
  defaultValue: () => true,
});

interface Page {
  readonly overview: StorageOverview;
  readonly entries: ReadonlyMap<string, StorageEntry>;
}

/** What agents left on the disks of this computer: how much it is, and removing it. */
export class Storage extends Context.Service<
  Storage,
  {
    readonly page: (options: {
      readonly showsFolders: boolean;
      /** Only the overview, for which nothing is looked for. */
      readonly isBrief?: boolean;
    }) => Stream.Stream<StoragePageUpdate>;
    readonly ask: (input: StorageAskInput) => Effect.Effect<StorageAnswer, StorageError>;
    readonly remove: (input: StorageRemoveInput) => Effect.Effect<void, StorageError>;
    readonly setFolder: (input: StorageSetFolderInput) => Effect.Effect<void, StorageError>;
    /** Clears temporary files of threads that are finished for long enough. Only on Linux. */
    readonly clearTemporaryFiles: Effect.Effect<void>;
  }
>()("t3/moorage/storage/Storage") {}

/** People who may only look get no folders, and not whose they are. */
function withoutFolders({ overview, entries }: Page): Page {
  const { folder: _folder, ...plain } = overview;
  return {
    overview: {
      ...plain,
      rust: null,
      aside: [],
      damagedNotes: [],
      disks: overview.disks.map(({ path: _path, ...disk }) => disk),
    },
    entries: new Map(
      [...entries].map(([id, { path: _path, thread: _thread, branch: _branch, ...entry }]) => [
        id,
        { ...entry, canRemove: false, canRemoveBuilds: false },
      ]),
    ),
  };
}

const isSame = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

function changesSince(previous: Page | null, next: Page): StoragePageUpdate {
  return {
    ...(previous !== null && isSame(previous.overview, next.overview)
      ? {}
      : { overview: next.overview }),
    entries: [...next.entries.values()].filter(
      (entry) => !isSame(previous?.entries.get(entry.id), entry),
    ),
    gone: [...(previous?.entries.keys() ?? [])].filter((id) => !next.entries.has(id)),
  };
}

/** Whether a disk has no parts that move. Not known of one that several make up. */
async function isStillDisk(device: number) {
  // As the C library puts the two numbers into one.
  const major = Math.floor(device / 256) % 4096;
  const minor = (device % 256) + Math.floor(device / 2 ** 20) * 256;
  const place = await NodeFSP.realpath(`/sys/dev/block/${major}:${minor}`);
  const read = (folder: string) => NodeFSP.readFile(`${folder}/queue/rotational`, "utf8");
  return (await read(place).catch(() => read(`${place}/..`))).trim() === "0";
}
const NOTHING_ASKED: StorageAnswer = {
  refusals: [],
  loses: {
    uncommitted: [],
    uncommittedCount: 0,
    ignored: [],
    ignoredCount: 0,
    commits: [],
    commitsCount: 0,
    tags: [],
    tagsCount: 0,
    gitFiles: [],
    builds: [],
    files: 0,
  },
  keptCommits: 0,
  hasOpenThread: false,
  mayLend: false,
  proof: "",
};
const totalOf = (builds: Inspected["builds"]) => builds.reduce((sum, { bytes }) => sum + bytes, 0);
const seconds = (ms: number) => Math.max(0, Math.floor(ms / 1000));

/** @public */
export const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const agentFolder = yield* AgentFolder.AgentFolder;
  const { checks } = yield* StorageCleanup.StorageCleanup;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const isInMemory = yield* AgentFolder.IsInMemory;
  const diskClock = yield* AgentFolder.DiskClock;
  const isOn = yield* CanRemove;
  // It relies on seeing which programs use a folder, and was only tried here.
  const clearsItself = (yield* ClearsTemporaryFiles) && platform === "linux";
  const layerScope = yield* Effect.scope;
  const context = yield* Effect.context<
    | AgentFolder.AgentFolder
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | ProcessRunner.ProcessRunner
    | ProjectionStore.ProjectionStoreV2
    | ProjectStore.ProjectStoreV2
    | RepositoryIdentityResolver.RepositoryIdentityResolver
    | ServerConfig.ServerConfig
    | SqlClient.SqlClient
    | StorageCleanup.StorageCleanup
    | TaskFolders.TaskFolders
  >();

  const salt = NodeCrypto.randomBytes(16);
  const idOf = (folder: string) =>
    NodeCrypto.createHmac("sha256", salt).update(folder).digest("base64url").slice(0, 16);

  const measuredFile = path.join(stateDir, "moorage-storage.json");
  const measured = new Map(
    Object.entries(
      yield* fileSystem.readFileString(measuredFile).pipe(
        Effect.flatMap(decodeMeasured),
        Effect.orElseSucceed((): Readonly<Record<string, Measured>> => ({})),
      ),
    ),
  );
  let keptAt = 0;
  const keepMeasured = Effect.suspend(() => encodeMeasured(Object.fromEntries(measured))).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: measuredFile, contents })),
    Effect.provideContext(context),
    Effect.catch((cause) => Effect.logWarning("Could not write down sizes of folders", { cause })),
  );
  const keepSometimes = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - keptAt < KEEP_AFTER_MS) return;
    keptAt = now;
    yield* keepMeasured;
  });

  /** When a folder could not be measured. */
  const failing = new Map<string, number>();
  let found: ReadonlyMap<string, FoundFolder> = new Map();
  let hasSearched = false;
  const working = new Map<string, "measuring" | "removing">();
  /** Those that a worker was given and hasn't come to yet. */
  const claimed = new Set<string>();
  const wake = yield* Queue.sliding<void>(1);
  const changed = yield* SubscriptionRef.make(0);
  const announce = SubscriptionRef.update(changed, (count) => count + 1);

  const search = Effect.fn("Storage.search")(function* () {
    // Its disk can be there by now, or its place free.
    yield* settleRemovals(layerScope);
    const current = yield* settings.getSettings;
    const threads = yield* readStorageThreads(current);
    const folders = yield* findFolders({ settings: current, threads });
    found = new Map(folders.map((one) => [idOf(one.path), one]));
    hasSearched = true;
  }, Effect.provideContext(context));

  const mountOf = Effect.fnUntraced(function* (folder: string, device: number) {
    let mount = folder;
    while (!isFilesystemRoot(mount, path)) {
      const parent = path.dirname(mount);
      const info = yield* fileSystem.stat(parent).pipe(Effect.option);
      if (info._tag === "None" || Number(info.value.dev) !== device) return mount;
      mount = parent;
    }
    return mount;
  });
  const readDisks = Effect.fnUntraced(function* (main: string) {
    const samples = new Map<number, string>();
    for (const one of found.values())
      if (!samples.has(one.device)) samples.set(one.device, one.path);
    const mainInfo = yield* fileSystem.stat(main).pipe(Effect.option);
    if (mainInfo._tag === "Some") samples.set(Number(mainInfo.value.dev), main);
    const disks = yield* Effect.forEach(samples, ([device, folder]) =>
      Effect.gen(function* () {
        const room = yield* Effect.tryPromise({
          try: () => NodeFSP.statfs(folder),
          catch: failed,
        }).pipe(Effect.timeout("2 seconds"));
        return {
          id: idOf(`disk ${device}`),
          path: yield* mountOf(folder, device),
          total: room.blocks * room.bsize,
          // In steps, or a viewer would get an update for every file anyone writes.
          free: Math.round((room.bavail * room.bsize) / 1e8) * 1e8,
          isMain: mainInfo._tag === "Some" && Number(mainInfo.value.dev) === device,
        } satisfies StorageDisk;
      }).pipe(Effect.option),
    );
    return disks
      .flatMap((disk) => (disk._tag === "Some" ? [disk.value] : []))
      .toSorted((left, right) => Number(right.isMain) - Number(left.isMain));
  });

  let rustProjects: NonNullable<StorageOverview["rust"]>["projects"] = [];
  const hasRustFolder = RUST_FOLDER_VARIABLES.some((name) => environment[name] !== undefined);
  let rustProjectsOf = "";
  const findRustProjects = Effect.fn("Storage.findRustProjects")(function* () {
    if (!hasRustFolder) return;
    const shells = yield* projectStore.listShells();
    // Asks Git once for each project, so not again until there is another one.
    const known = shells.map(({ id, workspaceRoot }) => `${id} ${workspaceRoot}`).join("\n");
    if (known === rustProjectsOf) return;
    rustProjectsOf = known;
    rustProjects = yield* Effect.filter(
      shells.map(({ id, title, workspaceRoot }) => ({ id, name: title, workspaceRoot })),
      ({ workspaceRoot }) =>
        git
          .execute({
            operation: "Storage.findRustProjects",
            cwd: workspaceRoot,
            args: ["ls-files", "-z", "--", "Cargo.toml", "**/Cargo.toml"],
            maxOutputBytes: 4_096,
            appendTruncationMarker: true,
          })
          .pipe(
            Effect.map(({ stdout }) => stdout !== ""),
            Effect.orElseSucceed(() => false),
          ),
      { concurrency: 2 },
    ).pipe(Effect.map((projects) => projects.map(({ id, name }) => ({ id, name }))));
  });

  const readOverview = Effect.fnUntraced(function* () {
    const place = yield* agentFolder.place;
    return {
      folder: place.folder,
      isFolderChosen: place.isChosen,
      disks: yield* readDisks(place.folder),
      temporary: { problem: place.problem, clearsItself },
      rust: hasRustFolder ? { projects: rustProjects } : null,
      isSearching: !hasSearched,
      aside: readAsides(stateDir),
      damagedNotes: readDamagedNotes(stateDir),
    } satisfies StorageOverview;
  });
  const buildPage = Effect.fnUntraced(function* () {
    const overview = yield* readOverview();
    const isIn = (folder: string) => {
      const relative = path.relative(overview.folder, folder);
      return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
    };
    const temporary = new Set(yield* agentFolder.temporaryFolders);
    const entries = [...found].map(([id, one]): StorageEntry => {
      const [thread] = one.threads;
      const size = measured.get(one.path);
      const states = one.threads.map(({ state }) => state);
      return {
        id,
        kind: one.kind,
        projectId: one.projectId,
        project: one.project,
        path: one.path,
        thread: thread === undefined ? null : { id: thread.id, title: thread.title },
        branch: one.branch,
        threadState: states.includes("open")
          ? "open"
          : states.includes("finished")
            ? "finished"
            : (states[0] ?? null),
        lastUsed: one.lastUsed === null ? null : seconds(one.lastUsed),
        isInFolder: isIn(one.path) || temporary.has(path.dirname(one.path)),
        disk: idOf(`disk ${one.device}`),
        measured:
          size === undefined
            ? null
            : {
                at: seconds(size.at),
                bytes: size.bytes,
                shared: size.shared,
                builds: size.builds,
                isUpTo: size.isUpTo,
                uncommitted: size.uncommitted,
                ignored: size.ignored,
                unpushed: size.unpushed,
                unfinished: size.unfinished,
              },
        couldNotMeasure: size === undefined && failing.has(one.path),
        stays:
          !clearsItself || one.kind !== "temporary" || size === undefined
            ? null
            : size.repositoryCount > 0
              ? "repository"
              : size.readOnly.length > 0
                ? "read-only"
                : null,
        isInUse: one.threads.some(({ isBusy }) => isBusy),
        isProject: one.isProject,
        worktrees: one.worktrees,
        canRemove:
          isOn &&
          !one.isProject &&
          !(size === undefined && failing.has(one.path)) &&
          (one.kind === "temporary" ||
            one.kind === "worktree" ||
            (one.kind === "clone" && one.worktrees === 0)),
        canRemoveBuilds:
          isOn && (one.kind === "clone" || one.kind === "worktree") && (size?.builds ?? 0) > 0,
        now: working.get(id) ?? null,
      };
    });
    return { overview, entries: new Map(entries.map((entry) => [entry.id, entry])) };
  });

  /** The same for all worktrees of a repository, so it is asked once for them. */
  const makeReadPushed = () => {
    const known = new Map<string, ReadonlyArray<string> | null>();
    return Effect.fnUntraced(function* (one: FoundFolder) {
      if (!known.has(one.repository))
        known.set(
          one.repository,
          yield* readPushed(one.path).pipe(
            Effect.map(({ not }) => not),
            Effect.orElseSucceed(() => null),
          ),
        );
      return known.get(one.repository) ?? null;
    });
  };

  /** What would make somebody think twice, besides changed files. */
  const readUnfinished = Effect.fnUntraced(
    function* (cwd: string) {
      const changed = yield* checks.branchChanged(cwd, undefined);
      if (changed === true) return "half-done" as const;
      if (changed !== false) return "no-branch" as const;
      return (yield* checks.hiddenTrackedChange(cwd, [])) === null ? null : ("hidden" as const);
    },
    Effect.orElseSucceed(() => "unclear" as const),
  );

  /**
   * What nobody measured yet comes first. Of these, what belongs to finished threads: that is what
   * can go. Then comes what was measured longest ago.
   */
  const nextToMeasure = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return (
      [...found]
        .filter(([id]) => !working.has(id) && !claimed.has(id))
        .map(([id, one]) => ({
          id,
          one,
          at: measured.get(one.path)?.at ?? failing.get(one.path) ?? 0,
          isOpen: one.threads.some(({ state }) => state === "open"),
        }))
        .filter(
          ({ one, at }) =>
            now - at >= ((one.lastUsed ?? 0) > at ? MEASURE_USED_AGAIN_MS : MEASURE_AGAIN_MS),
        )
        .toSorted((left, right) => left.at - right.at || Number(left.isOpen) - Number(right.isOpen))
        // Fewer towards the end, so that one worker doesn't wait for the other.
        .filter(
          (_, index, { length }) => index < Math.min(MEASURED_TOGETHER, Math.ceil(length / 4)),
        )
    );
  });

  const measureNext = Effect.fnUntraced(function* (
    readPushedOf: ReturnType<typeof makeReadPushed>,
  ) {
    const next = yield* nextToMeasure;
    if (next.length === 0) return false;
    for (const { id } of next) claimed.add(id);
    const waiting = [...next];
    const begin = Effect.suspend(() => {
      const [first] = waiting;
      if (first !== undefined && !working.has(first.id)) working.set(first.id, "measuring");
      return announce;
    });
    const paths = [...found.values()].map(({ path: folder }) => folder);
    yield* begin;
    yield* inspectAll(
      next.map(({ one }) => ({
        folder: one.path,
        skip: paths.flatMap((other) =>
          other.startsWith(one.path + path.sep) ? [path.relative(one.path, other)] : [],
        ),
        known: [""],
      })),
      false,
    ).pipe(
      Stream.runForEach(({ measured: size, problem }) =>
        Effect.gen(function* () {
          const { id, one } = waiting.shift()!;
          const at = yield* Clock.currentTimeMillis;
          if (size === null) {
            failing.set(one.path, at);
            measured.delete(one.path);
            yield* Effect.logWarning("Could not measure a folder", { problem });
          } else {
            const lookAtWork = Effect.gen(function* () {
              const builds = yield* confirmBuilds(one.path, size.builds);
              const work = yield* countLocalWork({
                cwd: one.path,
                isClone: one.kind === "clone",
                builds: builds.map(({ folder }) => folder),
                pushed: yield* readPushedOf(one),
              });
              const hasRepository = builds.some(({ repository }) => repository !== null);
              return { builds: totalOf(builds), ...work, hasRepository };
            });
            const [{ hasRepository, ...work }, unfinished] =
              one.kind === "clone" || one.kind === "worktree"
                ? yield* Effect.all([lookAtWork, readUnfinished(one.path)], { concurrency: 2 })
                : [
                    {
                      builds: totalOf(size.builds),
                      uncommitted: null,
                      ignored: null,
                      unpushed: null,
                      hasRepository: false,
                    },
                    null,
                  ];
            // It may have been removed meanwhile.
            if (found.has(id) && working.get(id) !== "removing") {
              failing.delete(one.path);
              measured.set(one.path, {
                ...size,
                ...work,
                unfinished: unfinished ?? (hasRepository ? "repository" : null),
                at,
              });
            }
          }
          claimed.delete(id);
          if (working.get(id) === "measuring") working.delete(id);
          yield* begin;
          yield* keepSometimes;
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          for (const { id } of next) {
            claimed.delete(id);
            if (working.get(id) === "measuring") working.delete(id);
          }
        }),
      ),
    );
    // Those it never came to, as when it was ended from outside, must not be tried without end.
    const at = yield* Clock.currentTimeMillis;
    for (const { one } of waiting) failing.set(one.path, at);
    return true;
  }, Effect.provideContext(context));

  const countAtOnce = Effect.gen(function* () {
    if (platform === "darwin") return MEASURED_AT_ONCE;
    if (platform !== "linux") return 1;
    const devices = new Set([...found.values()].map(({ device }) => device));
    const areStill = yield* Effect.forEach(devices, (device) =>
      Effect.promise(() => isStillDisk(device).catch(() => false)),
    );
    return areStill.every(Boolean) ? MEASURED_AT_ONCE : 1;
  });
  const measureAll = Effect.gen(function* () {
    const readPushedOf = makeReadPushed();
    const atOnce = yield* countAtOnce;
    const measureOn = Effect.repeat(measureNext(readPushedOf), { while: (isMore) => isMore });
    yield* Effect.all(
      Array.from({ length: atOnce }, () => measureOn),
      { concurrency: atOnce, discard: true },
    );
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not measure folders", { cause })),
    Effect.ensuring(keepMeasured),
    Effect.andThen(announce),
  );
  /** Once somebody looked, a round goes on without them: on many folders it takes minutes. */
  const round = yield* FiberHandle.make();
  const startRound = FiberHandle.run(round, measureAll, { onlyIfMissing: true });

  /** One reader for everyone who looks, which ends with the last of them. */
  const readPages = Effect.gen(function* () {
    yield* Effect.gen(function* () {
      for (;;) {
        yield* search().pipe(
          Effect.catchCause((cause) => Effect.logWarning("Could not look for folders", { cause })),
        );
        yield* announce;
        yield* startRound;
        // Ends when somebody removed something or chose a folder.
        yield* findRustProjects().pipe(
          Effect.catch((cause) => Effect.logWarning("Could not look for Rust", { cause })),
          Effect.andThen(announce),
          Effect.andThen(Effect.sleep(LOOK_AGAIN)),
          Effect.raceFirst(Queue.take(wake)),
        );
      }
    }).pipe(Effect.forkScoped);
    return SubscriptionRef.changes(changed).pipe(Stream.mapEffect(buildPage, { concurrency: 1 }));
  });
  const pages = yield* Stream.unwrap(readPages).pipe(
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  /** Begins at once, and looks again after each change as well as from time to time. */
  const briefs = Stream.merge(
    SubscriptionRef.changes(changed),
    Stream.fromSchedule(Schedule.spaced(LOOK_AGAIN)),
  ).pipe(
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.mapEffect(() =>
      Effect.map(readOverview(), (overview): Page => ({ overview, entries: new Map() })),
    ),
  );
  const page: Storage["Service"]["page"] = ({ showsFolders, isBrief = false }) =>
    (isBrief ? briefs : pages).pipe(
      Stream.map((next) => (showsFolders ? next : withoutFolders(next))),
      Stream.mapAccum(
        () => null as Page | null,
        (previous, next) => [next, [changesSince(previous, next)]] as const,
      ),
      Stream.filter(
        ({ overview, entries, gone }) =>
          overview !== undefined || entries.length > 0 || gone.length > 0,
      ),
    );

  const isThreadBusy = (threads: ReadonlyArray<StorageThread>) =>
    Effect.findFirst(threads, ({ id }) => checks.isThreadBusy(id)).pipe(Effect.map(Option.isSome));

  const look = Effect.fn("Storage.look")(function* (
    { id, part }: StorageAskInput,
    removal?: Removal,
  ) {
    const one = found.get(id);
    if (one === undefined) {
      return yield* new StorageError({ reason: "refused", refusals: [{ reason: "gone" }] });
    }
    const seen = yield* lookAt({
      found: one,
      part,
      isThreadBusy: yield* isThreadBusy(one.threads),
      clones: [...found.values()]
        .filter(({ kind, path: other }) => kind === "clone" && other !== one.path)
        .map(({ path: other }) => other),
      ...(removal === undefined ? {} : { removal }),
    });
    return { one, seen };
  });
  const switchedOff: StorageRefusal = { reason: "switched-off" };
  const ask: Storage["Service"]["ask"] = Effect.fn("Storage.ask")(
    function* (input) {
      if (!isOn) return { ...NOTHING_ASKED, refusals: [switchedOff] };
      return (yield* look(input)).seen.answer;
    },
    mapFailure,
    Effect.provideContext(context),
  );

  /** Everything is looked at again here, and must be what the owner agreed to. */
  const lookAgain = Effect.fnUntraced(function* (input: StorageRemoveInput, removal?: Removal) {
    const { seen } = yield* look(input, removal);
    const { refusals, proof } = seen.answer;
    if (refusals.length > 0) return yield* new StorageError({ reason: "refused", refusals });
    if (proof !== input.proof || seen.agreed === null)
      return yield* new StorageError({ reason: "changed" });
    return { ...seen, agreed: seen.agreed };
  });

  const removeNow = Effect.fn("Storage.removeNow")(function* (input: StorageRemoveInput) {
    const one = found.get(input.id);
    if (one === undefined)
      return yield* new StorageError({ reason: "refused", refusals: [{ reason: "gone" }] });
    if (one.kind === "temporary") {
      const name = path.basename(one.path);
      return yield* agentFolder.withThreadFolder(
        name,
        Effect.gen(function* () {
          yield* withRemoval(one.path, null, (removal) =>
            Effect.flatMap(lookAgain(input, removal), ({ agreed }) =>
              removeLookedAt(removal, agreed, { looksAtVariables: true }),
            ),
          );
          // Agents that start expect this one to be there.
          if (name === AgentFolder.SHARED_NAME)
            yield* fileSystem.makeDirectory(one.path, { mode: 0o700 });
        }),
      );
    }
    yield* withWorkspaceLease(
      one.path,
      Effect.gen(function* () {
        const inUse = { looksAtVariables: false };
        if (input.part === "builds") {
          const { agreed } = yield* lookAgain(input);
          return yield* Effect.forEach(
            agreed.builds,
            ({ folder }) =>
              withRemoval(path.join(one.path, folder), null, (removal) =>
                removeLookedAt(removal, null, inUse),
              ),
            { discard: true },
          );
        }
        const place = yield* readGitPlace(one.path);
        const admin = place?.kind === "worktree" ? place.admin : null;
        yield* withRemoval(one.path, admin, (removal) =>
          Effect.gen(function* () {
            const { agreed, needsForce } = yield* lookAgain(input, removal);
            if (admin === null) return yield* removeLookedAt(removal, agreed, inUse);
            yield* checks.removeWorktree({
              worktreePath: one.path,
              force: needsForce,
              ownLock: reasonOf(removal.id),
              removeFolder: () =>
                removeLookedAt(removal, agreed, inUse).pipe(
                  Effect.provideContext(context),
                  Effect.as(undefined),
                ),
            });
          }),
        );
      }),
    );
  });

  const removing = yield* Semaphore.make(1);
  const remove: Storage["Service"]["remove"] = Effect.fn("Storage.remove")(
    function* (input) {
      if (!isOn) return yield* new StorageError({ reason: "refused", refusals: [switchedOff] });
      if (working.get(input.id) === "removing")
        return yield* new StorageError({ reason: "refused" });
      const one = found.get(input.id);
      working.set(input.id, "removing");
      yield* announce;
      const run = removing.withPermit(removeNow(input)).pipe(
        mapFailure,
        // A failure can have removed some of the builds.
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error.reason === "failed" && one !== undefined) measured.delete(one.path);
          }),
        ),
        Effect.tap(() => {
          if (one !== undefined) measured.delete(one.path);
          return Effect.logInfo("Removed a folder on the Builds page", {
            kind: one?.kind,
            part: input.part,
          });
        }),
        Effect.ensuring(
          Effect.gen(function* () {
            working.delete(input.id);
            if (one !== undefined) {
              const isThere = yield* fileSystem
                .exists(one.path)
                .pipe(Effect.orElseSucceed(() => true));
              if (!isThere) found = new Map([...found].filter(([id]) => id !== input.id));
            }
            yield* Queue.offer(wake, undefined);
            yield* announce;
          }),
        ),
      );
      // Goes on when the one who asked leaves: half a removal is worse than none.
      const fiber = yield* run.pipe(Effect.forkIn(layerScope, { startImmediately: true }));
      yield* Fiber.join(fiber);
    },
    mapFailure,
    Effect.provideContext(context),
  );

  const setFolder: Storage["Service"]["setFolder"] = Effect.fn("Storage.setFolder")(function* ({
    folder: given,
  }) {
    const refuse = (reason: StorageError["reason"]) => new StorageError({ reason });
    if (isManagedSettingPath(settings.managedPolicy, "agentFolder"))
      return yield* refuse("locked-setting");
    const text = given.trim();
    if (text !== "") {
      const expanded = expandHomePath(text, home);
      if (!path.isAbsolute(expanded)) return yield* refuse("not-absolute");
      const folder = path.resolve(expanded);
      if (isFilesystemRoot(folder, path)) return yield* refuse("whole-disk");
      const isThere = yield* fileSystem.exists(folder);
      // Looked at from the last folder there is, before anything is made.
      let present = folder;
      while (!(yield* fileSystem.exists(present))) present = path.dirname(present);
      if (yield* isInMemory(present)) return yield* refuse("in-memory");
      const real = yield* fileSystem.realPath(present);
      const repository = yield* git
        .execute({
          operation: "Storage.setFolder",
          cwd: real,
          args: ["rev-parse", "--show-toplevel"],
          allowNonZeroExit: true,
        })
        .pipe(Effect.orElseSucceed(() => ({ exitCode: 1 })));
      if (repository.exitCode === 0) return yield* refuse("in-repository");
      if (!isThere)
        yield* fileSystem
          .makeDirectory(folder, { recursive: true, mode: 0o700 })
          .pipe(Effect.mapError(() => refuse("not-writable")));
      yield* fileSystem
        .access(folder, { writable: true })
        .pipe(Effect.mapError(() => refuse("not-writable")));
    }
    yield* agentFolder.choose(text);
    yield* Queue.offer(wake, undefined);
    yield* announce;
  }, mapFailure);

  /** Folders that stay for a reason that doesn't go away by itself, and until when. */
  const passedOver = new Map<string, number>();
  const clearTemporaryFiles = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    const days = current.temporaryFilesAfterDays;
    if (days === null || !clearsItself) return;
    const folders: string[] = [];
    const startedAt = yield* Clock.currentTimeMillis;
    for (const root of yield* agentFolder.temporaryFolders) {
      for (const { name, type } of yield* fileSystem.readDirectoryEntries(root)) {
        const folder = path.join(root, name);
        if (type === "Directory" && (passedOver.get(folder) ?? 0) <= startedAt)
          folders.push(folder);
      }
    }
    if (folders.length === 0) return;
    const names = new Map<string, string>();
    const nameOf = (id: string) => {
      const name = names.get(id) ?? agentFolder.nameOf(id);
      names.set(id, name);
      return name;
    };
    const byName = Map.groupBy(yield* readStorageThreads(current), ({ id }) => nameOf(id));
    const now = yield* Clock.currentTimeMillis;
    const isDue = (threads: ReadonlyArray<StorageThread>) =>
      threads.length > 0 &&
      threads.every(
        ({ finishedAt, mayGoOn }) =>
          !mayGoOn && finishedAt !== null && now - finishedAt >= days * DAY_MS,
      );
    const threadsOf = (folder: string) => byName.get(path.basename(folder)) ?? [];
    /** The database can be old or a copy, so the files themselves have to say that they are done with. */
    const passOver = (folder: string, why: string) => {
      passedOver.set(folder, startedAt + DAY_MS);
      return Effect.logInfo("Left temporary files of a finished thread alone", { why }).pipe(
        Effect.as(false),
      );
    };
    /**
     * Whether everything the decision rests on is as it was when it was made. Only these threads are
     * read: all of them again for each of many folders would take minutes.
     */
    const isUnchanged = Effect.fnUntraced(function* (folder: string) {
      const latest = yield* settings.getSettings;
      if (latest.temporaryFilesAfterDays !== days) return false;
      const threads = threadsOf(folder);
      const sharing = (yield* readThreadIds).filter((id) => nameOf(id) === path.basename(folder));
      if (sharing.length !== threads.length) return false;
      const ids = threads.map(({ id }) => id);
      if (!isSame(yield* readTheseThreads(ids, latest), threads)) return false;
      const all = threads.flatMap(({ id, above }) => [id, ...above]);
      return Option.isNone(yield* Effect.findFirst(all, checks.isThreadBusy));
    });
    const due = folders.filter((folder) => isDue(threadsOf(folder)));
    if (due.length === 0) return;
    let cleared = 0;
    for (const folder of due) {
      const name = path.basename(folder);
      const isCleared = yield* agentFolder
        .withThreadFolder(
          name,
          Effect.gen(function* () {
            // Those before it can have taken minutes.
            if (!(yield* isUnchanged(folder))) return false;
            if (!(yield* agentFolder.isOwn(folder)))
              return yield* passOver(folder, "it is not known who made them");
            const inside = yield* inspect(folder, []);
            if (inside.repositoryCount > 0)
              return yield* passOver(folder, "there is a repository among them");
            if (!inside.isWhole) return yield* passOver(folder, "not all of them can be read");
            if (inside.readOnly.length > 0)
              return yield* passOver(folder, "some are write-protected or another user's");
            const time = yield* diskClock(path.dirname(folder));
            // Also false for a time in the future.
            if (time === null || !(inside.newest <= time - days * DAY_MS)) return false;
            const programs = yield* programsUsing([folder], { looksAtVariables: true });
            if (programs === null || programs.get(folder)!.size > 0) return false;
            // Looking through it can have taken long as well.
            if (!(yield* isUnchanged(folder))) return false;
            yield* withRemoval(folder, null, (removal) =>
              removeLookedAt(
                removal,
                { known: [], seen: inside, builds: [] },
                { looksAtVariables: true, isStillWanted: isUnchanged(folder) },
              ),
            );
            return true;
          }),
        )
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not clear temporary files of a thread", { cause }).pipe(
              Effect.andThen(passOver(folder, "removing them failed")),
            ),
          ),
        );
      if (isCleared) cleared += 1;
    }
    if (cleared > 0) {
      yield* Effect.logInfo("Cleared temporary files of finished threads", { threads: cleared });
      yield* Queue.offer(wake, undefined);
    }
  }).pipe(
    Effect.withSpan("Storage.clearTemporaryFiles"),
    Effect.provideContext(context),
    Effect.catchCause((cause) => Effect.logWarning("Could not clear temporary files", { cause })),
  );
  yield* forkParked(
    clearTemporaryFiles.pipe(Effect.repeat(Schedule.spaced(CLEAR_INTERVAL)), Effect.asVoid),
  );

  return Storage.of({ page, ask, remove, setFolder, clearTemporaryFiles });
});

export const layer = Layer.effect(Storage, make);
