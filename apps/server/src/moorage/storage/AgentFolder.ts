// oxlint-disable effecttsgo/node-builtin-import -- what kind of file system holds a folder, and a short name for a thread.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { StorageTemporary } from "@t3tools/contracts/moorageStorage";
import type { ServerSettings as Settings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { isFilesystemRoot } from "../../worktreesDirectory.ts";
import {
  applyAgentVariables,
  RUST_BUILDS_VARIABLE,
  RUST_FOLDER_VARIABLES,
  temporaryVariables,
} from "./agentVariables.ts";
import { layerSettled } from "./lookThrough.ts";
import { MARK } from "./measureWorker.ts";

/** Chromium ends at its start when the folder for temporary files has 64 characters (measured). */
const LONGEST_TEMPORARY_PATH = 62;
const THREAD_NAME_LENGTH = 8;
/** The second one where somebody else already has the first. */
const TEMPORARY_NAMES = ["tmp", "moorage-tmp"];
export const SHARED_NAME = "shared";
/** Of `statfs`: tmpfs and ramfs. */
const MEMORY_FILE_SYSTEMS: ReadonlyArray<number> = [0x01021994, 0x858458f6];
/** Without letters or digits that look alike. */
const LETTERS = "abcdefghjkmnpqrstuvwxyz023456789";

const Places = Schema.fromJsonString(Schema.Array(Schema.String));
const decodePlaces = Schema.decodeEffect(Places);
const encodePlaces = Schema.encodeEffect(Places);

const shortHash = (text: string, length: number) =>
  Array.from(NodeCrypto.createHash("sha256").update(text).digest().subarray(0, length), (byte) =>
    LETTERS.charAt(byte % LETTERS.length),
  ).join("");

/** Tests run in a folder that some computers keep in memory. */
export const IsInMemory = Context.Reference<(folder: string) => Effect.Effect<boolean>>(
  "t3/moorage/storage/AgentFolder/IsInMemory",
  {
    defaultValue: () => (folder) =>
      Effect.promise(() =>
        NodeFSP.statfs(folder).then(
          ({ type }) => MEMORY_FILE_SYSTEMS.includes(type),
          () => false,
        ),
      ),
  },
);

/** What time it is for the files of a folder, or null when that can't be told. */
export const DiskClock = Context.Reference<(folder: string) => Effect.Effect<number | null>>(
  "t3/moorage/storage/AgentFolder/DiskClock",
  {
    defaultValue: () => (folder) =>
      Effect.promise(async () => {
        const probe = NodePath.join(folder, `.moorage-clock-${NodeCrypto.randomUUID()}`);
        try {
          await NodeFSP.writeFile(probe, "", { flag: "wx" });
          return (await NodeFSP.lstat(probe)).mtimeMs;
        } catch {
          return null;
        } finally {
          await NodeFSP.rm(probe, { force: true });
        }
      }),
  },
);

export interface AgentPlace {
  readonly folder: string;
  readonly isChosen: boolean;
  /** Null while there is a problem: agents then keep the one they have by themselves. */
  readonly temporaryFolder: string | null;
  readonly problem: StorageTemporary["problem"];
}

/** The one folder of this computer for what agents make, and what tells agents about it. */
export class AgentFolder extends Context.Service<
  AgentFolder,
  {
    readonly place: Effect.Effect<AgentPlace>;
    /** Saves the choice, and where worktrees go with it unless a person set another place. */
    readonly choose: (folder: string) => Effect.Effect<void, ServerSettingsError>;
    /** The name of a thread's folder, which leads back to it. Its ID is too long for a path. */
    readonly nameOf: (threadId: string) => string;
    /** Whether this very server made the folder. */
    readonly isOwn: (folder: string) => Effect.Effect<boolean>;
    /** Every place where folders of threads can be: also those of an earlier choice. */
    readonly temporaryFolders: Effect.Effect<ReadonlyArray<string>>;
    /** What a thread's agent, and all it starts, gets. Makes the thread's folder. */
    readonly environmentFor: (thread: {
      readonly id: ThreadId;
      readonly projectId: ProjectId;
      readonly folder: string;
      /** Those read the files of a login again, which can set what was taken away before. */
      readonly startsLoginShells: boolean;
    }) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
    /** Nobody makes or removes this folder of a thread meanwhile. */
    readonly withThreadFolder: <A, E, R>(
      name: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/moorage/storage/AgentFolder") {}

/** @public */
export const make = Effect.gen(function* () {
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const server = yield* HostProcess.Environment;
  const userId = yield* HostProcess.UserId;
  const isInMemory = yield* IsInMemory;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const isThere = (folder: string) =>
    fileSystem.stat(folder).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
  const canWrite = (folder: string) =>
    fileSystem.access(folder, { writable: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const isShortEnough = (folder: string) =>
    platform === "win32" ||
    path.join(folder, "x".repeat(THREAD_NAME_LENGTH)).length <= LONGEST_TEMPORARY_PATH;

  const folderOf = (setting: string) => {
    if (setting === "") return null;
    const expanded = expandHomePath(setting, home);
    if (!path.isAbsolute(expanded)) return null;
    const resolved = path.resolve(expanded);
    return isFilesystemRoot(resolved, path) ? null : resolved;
  };

  // Data that was copied, as for a test server, knows the same threads, but is not their server.
  const identity = yield* Effect.gen(function* () {
    const { ino } = yield* fileSystem.stat(stateDir);
    return NodeCrypto.createHash("sha256")
      .update(`${yield* fileSystem.realPath(stateDir)}\0${Option.getOrElse(ino, () => 0)}`)
      .digest("hex")
      .slice(0, 32);
  }).pipe(Effect.orElseSucceed(() => NodeCrypto.randomUUID()));
  const nameOf = (threadId: string) => shortHash(`${identity} ${threadId}`, THREAD_NAME_LENGTH);
  const markOf = (folder: string) =>
    fileSystem.readFileString(path.join(folder, MARK)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => null),
    );
  const isOwn = (folder: string) => Effect.map(markOf(folder), (mark) => mark === identity);

  /** Null for one of somebody else, or a link: what is in it is not ours to look after. */
  const isUsable = Effect.fnUntraced(function* (folder: string) {
    const info = yield* Effect.promise(() => NodeFSP.lstat(folder).catch(() => null));
    if (info === null) return true;
    const isOurs = userId === undefined || platform === "win32" || info.uid === userId;
    return info.isDirectory() && isOurs && (yield* markOf(folder)) !== null;
  });
  // Untraced: the page asks for it with every change.
  const placeFor = Effect.fnUntraced(function* (setting: string) {
    const chosen = folderOf(setting);
    const folder = chosen ?? baseDir;
    const place = { folder, isChosen: chosen !== null, temporaryFolder: null };
    if (!(yield* isThere(folder))) return { ...place, problem: "not-there" as const };
    if (yield* isInMemory(folder)) return { ...place, problem: "in-memory" as const };
    const [name] = yield* Effect.filter(TEMPORARY_NAMES, (one) => isUsable(path.join(folder, one)));
    if (name === undefined || !(yield* canWrite(folder)))
      return { ...place, problem: "not-writable" as const };
    const temporaryFolder = path.join(folder, name);
    if (!isShortEnough(temporaryFolder)) return { ...place, problem: "too-long" as const };
    return { ...place, temporaryFolder, problem: null };
  });

  const readSetting = settings.getSettings.pipe(
    Effect.map(({ agentFolder }) => agentFolder),
    Effect.orElseSucceed(() => ""),
  );
  const place = Effect.flatMap(readSetting, placeFor);

  // Every part of T3 Code that makes or looks for worktrees goes by its own setting alone.
  const worktreesIn = (folder: string) => (folder === "" ? "" : path.join(folder, "worktrees"));
  const isSame = (left: string, right: string) => {
    const [one, other] = [left, right].map((setting) =>
      path.resolve(expandHomePath(setting, home)),
    );
    return platform === "win32" ? one?.toLowerCase() === other?.toLowerCase() : one === other;
  };
  const maySetWorktrees = !isManagedSettingPath(settings.managedPolicy, "worktreesDirectory");
  const choose: AgentFolder["Service"]["choose"] = Effect.fn("AgentFolder.choose")(
    function* (folder) {
      for (let isWritten = false; !isWritten;) {
        const { agentFolder, worktreesDirectory } = yield* settings.getSettings;
        const follows =
          worktreesDirectory === "" ||
          (agentFolder !== "" && isSame(worktreesDirectory, worktreesIn(agentFolder)));
        yield* settings.updateSettings(
          {
            agentFolder: folder,
            ...(maySetWorktrees && follows ? { worktreesDirectory: worktreesIn(folder) } : {}),
          },
          // Somebody can have set another place since, and then it is looked at again.
          (latest) =>
            (isWritten =
              latest.agentFolder === agentFolder &&
              latest.worktreesDirectory === worktreesDirectory),
        );
      }
    },
  );
  /**
   * Earlier versions didn't write it. T3 Code remembers a place that was set before, so one that is
   * there says that a person emptied the setting since.
   */
  const lacksWorktrees = (current: Settings) =>
    current.agentFolder !== "" &&
    current.worktreesDirectory === "" &&
    !current.previousWorktreesDirectories.some((one) =>
      isSame(one, worktreesIn(current.agentFolder)),
    );
  const writeWorktreesOnce = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    if (!maySetWorktrees || !lacksWorktrees(current)) return;
    yield* settings.updateSettings(
      { worktreesDirectory: worktreesIn(current.agentFolder) },
      (latest) => latest.agentFolder === current.agentFolder && lacksWorktrees(latest),
    );
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not write down where worktrees go", { cause }),
    ),
  );

  // Written down, so that what an earlier choice left behind is still found after a restart.
  const placesFile = path.join(stateDir, "moorage-temporary-folders.json");
  const places = new Set(
    yield* fileSystem.readFileString(placesFile).pipe(
      Effect.flatMap(decodePlaces),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ),
  );
  const remember = Effect.fnUntraced(
    function* (folder: string) {
      if (places.has(folder)) return;
      places.add(folder);
      yield* writeFileStringAtomically({
        filePath: placesFile,
        contents: `${yield* encodePlaces([...places])}\n`,
      });
    },
    Effect.provideContext(context),
    Effect.catch((cause) =>
      Effect.logWarning("Could not write down where temporary files go", { cause }),
    ),
  );
  const temporaryFolders = Effect.suspend(() => Effect.filter([...places], isThere));

  const making = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>();
  const withThreadFolder: AgentFolder["Service"]["withThreadFolder"] = (name, effect) =>
    Effect.suspend(() => {
      const own = making.get(name) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
      making.set(name, own);
      own.users += 1;
      return own.lock.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            own.users -= 1;
            if (own.users === 0) making.delete(name);
          }),
        ),
      );
    });

  /** Rights and mark are only given to what is made here. */
  const makeMarked = Effect.fnUntraced(
    function* (folder: string) {
      yield* fileSystem.makeDirectory(folder, { mode: 0o700 });
      yield* fileSystem.writeFileString(path.join(folder, MARK), `${identity}\n`);
    },
    Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void),
  );

  const temporaryFor = Effect.fnUntraced(
    function* (temporaryFolder: string, name: string) {
      yield* remember(temporaryFolder);
      yield* withThreadFolder("", makeMarked(temporaryFolder));
      const folder = path.join(temporaryFolder, name);
      yield* withThreadFolder(name, makeMarked(folder));
      const info = yield* Effect.promise(() => NodeFSP.lstat(folder));
      const isOurs = userId === undefined || platform === "win32" || info.uid === userId;
      return info.isDirectory() && isOurs ? folder : null;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not make a folder for temporary files", { cause }).pipe(
        Effect.as(null),
      ),
    ),
  );

  /** A project says itself where its Rust builds go, and the variable would win over that. */
  const namesTargetFolder = Effect.fnUntraced(function* (folder: string) {
    const folders = [server.CARGO_HOME ?? path.join(home, ".cargo")];
    for (let one = folder; ; one = path.dirname(one)) {
      folders.push(path.join(one, ".cargo"));
      if (isFilesystemRoot(one, path)) break;
    }
    const texts = yield* Effect.forEach(
      folders.flatMap((one) => [path.join(one, "config.toml"), path.join(one, "config")]),
      (file) => fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      { concurrency: 8 },
    );
    return texts.some((text) => /^[^#\n]*\btarget-dir\b/m.test(text));
  });

  const environmentFor: AgentFolder["Service"]["environmentFor"] = Effect.fn(
    "AgentFolder.environmentFor",
  )(function* (thread) {
    const values: Record<string, string> = {};
    const { temporaryFolder } = yield* place;
    const temporary =
      temporaryFolder === null ? null : yield* temporaryFor(temporaryFolder, nameOf(thread.id));
    if (temporary !== null)
      for (const name of temporaryVariables(platform)) values[name] = temporary;
    const all = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (all !== null) {
      const { rustBuilds } = resolveProjectSettings(all, thread.projectId).settings;
      const hasCargo = fileSystem.exists(path.join(thread.folder, "Cargo.toml")).pipe(
        Effect.orElseSucceed(() => false),
        Effect.flatMap((exists) =>
          exists
            ? Effect.map(namesTargetFolder(thread.folder), (names) => !names)
            : Effect.succeed(false),
        ),
      );
      for (const name of RUST_FOLDER_VARIABLES) {
        const folder = server[name];
        if (folder === undefined) continue;
        values[RUST_BUILDS_VARIABLE] = rustBuilds;
        // Said again, because an agent that several threads share was started without it.
        if (rustBuilds === "computer") values[name] = folder;
        // Where Cargo builds by itself. For a project further down in its folder it is not.
        else if (thread.startsLoginShells && (yield* hasCargo))
          values[name] = path.join(thread.folder, "target");
      }
      if (!all.rustIncremental && server.CARGO_INCREMENTAL === undefined)
        values.CARGO_INCREMENTAL = "0";
    }
    return Object.fromEntries(
      Object.entries(values).map(([name, value]) => [
        name,
        Redacted.make(value, { label: ProviderAdapter.NEXT_START_LABEL }),
      ]),
    );
  });

  const apply = Effect.fnUntraced(function* (current: {
    readonly agentFolder: string;
    readonly rustBuilds: "worktree" | "computer";
  }) {
    const { temporaryFolder } = yield* placeFor(current.agentFolder);
    applyAgentVariables({
      platform,
      sharedTemporaryFolder:
        temporaryFolder === null ? null : yield* temporaryFor(temporaryFolder, SHARED_NAME),
      rustBuilds: current.rustBuilds,
    });
  });
  const changes = yield* settings.subscribeChanges;
  yield* Effect.acquireRelease(
    settings.getSettings.pipe(
      Effect.orElseSucceed(() => ({ agentFolder: "", rustBuilds: "worktree" as const })),
      Effect.flatMap(apply),
    ),
    () => Effect.sync(() => applyAgentVariables(undefined)),
  );
  yield* forkParked(Stream.runForEach(changes, apply));
  // Not before this server is the one that stays: after an undone update the older version would take
  // it for a person's own place, and worktrees would no longer go with the folder. One made in the
  // moment until it is written goes to the data folder, which always counts as the app's own.
  yield* forkParked(writeWorktreesOnce);

  return AgentFolder.of({
    nameOf,
    isOwn,
    place,
    choose,
    temporaryFolders,
    environmentFor,
    withThreadFolder,
  });
});

export const layer = Layer.effect(AgentFolder, make).pipe(
  // Everything that looks at folders of threads is built after this.
  Layer.provide(layerSettled),
);
