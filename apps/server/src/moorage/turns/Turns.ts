import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type AgentMemoryEnd,
  type EndedTurn,
  type TurnCommand,
  type TurnProject,
  type TurnsCounts,
  type TurnsPage,
  type TurnsPageUpdate,
  type TurnsSetLimitInput,
  type TurnsSetOffInput,
  type TurnsStopInput,
  TurnsControlError,
} from "@t3tools/contracts/moorageTurns";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as NodeOS from "node:os";

import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AgentMemoryEnds from "../agentMemory/agentMemoryEnds.ts";
import { agentMemoryLimits, DEFAULT_AGENT_MEMORY } from "../agentMemory/agentMemoryLimits.ts";
import { agentWorkers } from "../agentWorkers.ts";
import {
  CGROUPS,
  groupMemory,
  type LooseProcess,
  type SeenCommands,
  readLoose,
  readText,
  userGroup,
} from "./looseCommands.ts";
import {
  automaticTotal,
  HISTORY_NEWEST,
  type HistoryEntry,
  type LimitsFile,
  type LimitsRead,
  type LineEntry,
  mainFolder,
  makeHistoryReader,
  readLine,
} from "./turnFiles.ts";
import * as TurnLimits from "./turnLimits.ts";

const GB = 1024 ** 3;
/** The memory of commands, while somebody has the page open. */
const FIGURES_INTERVAL = Duration.seconds(5);
/** What is not in line takes looking through the programs of large groups. */
const LOOSE_INTERVAL_MS = 10_000;
/** For the count on the button: a command killed together with its `turn` changes no file. */
const CHECK_INTERVAL = Duration.seconds(30);
/** Commands write their files one after the other; together they are read once. */
const SETTLE = Duration.millis(200);

interface LiveEntry extends LineEntry {
  readonly paused: boolean;
  readonly used: number | null;
}

/** Finer steps would send every viewer an update at each reading. */
const roundTo = (bytes: number, step: number) => Math.round(bytes / step) * step;
const roundUsed = (bytes: number) => Math.round(roundTo(bytes, GB / 10));

const countsOf = ({ status, off, commands }: TurnsPage): TurnsCounts => {
  const own = commands.filter((command) => !command.inside);
  const running = own.filter((command) => command.started !== null).length;
  return { status, off, running, waiting: own.length - running };
};

/** The names of folders that belong to no project. Equal ones are told apart by what is above them. */
function namesOfFolders(folders: ReadonlyArray<string>, taken: ReadonlyArray<string>) {
  const endOf = (folder: string, parts: number) =>
    folder
      .split("/")
      .filter((part) => part !== "")
      .slice(-parts)
      .join("/");
  return new Map(
    folders.map((folder) => {
      const name = endOf(folder, 1) || folder;
      const isShared = (parts: number) =>
        folders.some((other) => other !== folder && endOf(other, parts) === endOf(folder, parts));
      if (!isShared(1) && !taken.includes(name)) return [folder, name] as const;
      let parts = 2;
      while (parts < folder.length && isShared(parts)) parts += 1;
      return [folder, `${name} (${endOf(folder, parts).slice(0, -name.length - 1)})`] as const;
    }),
  );
}

/** People who may only look get no command lines, and not whose they are. */
function withoutCommands(page: TurnsPage): TurnsPage {
  const plain = <Item extends { readonly thread?: unknown; readonly command?: unknown }>({
    thread: _thread,
    command: _command,
    ...item
  }: Item) => item;
  return {
    ...page,
    commands: page.commands.map(plain),
    loose: page.loose.map(plain),
    ended: page.ended.map(plain),
    memoryEnds: page.memoryEnds.map(plain),
  };
}

const isSame = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

function changedParts(
  previous: TurnsPage | null,
  next: TurnsPage,
  takesChanges: boolean,
): TurnsPageUpdate {
  if (previous === null) return next;
  const { commands, ended, ...others } = Object.fromEntries(
    Object.entries(next).filter(
      ([name, value]) => !isSame(previous[name as keyof TurnsPage], value),
    ),
  ) as Partial<TurnsPage>;
  const whole = {
    ...others,
    ...(commands === undefined ? {} : { commands }),
    ...(ended === undefined ? {} : { ended }),
  };
  if (!takesChanges) return whole;
  const oldCommands = new Map(previous.commands.map((command) => [command.id, command]));
  const oldEnded = new Map(previous.ended.map((command) => [command.id, command]));
  const newEnded = new Set(next.ended.map(({ id }) => id));
  // What has ended stays as it is, unless a project got another name.
  const isEndedAnew = ended?.some((command) => {
    const old = oldEnded.get(command.id);
    return old !== undefined && !isSame(old, command);
  });
  return {
    ...others,
    ...(commands === undefined
      ? {}
      : {
          commandChanges: {
            changed: commands.filter((command) => !isSame(oldCommands.get(command.id), command)),
            order: commands.map(({ id }) => id),
          },
        }),
    ...(ended === undefined
      ? {}
      : isEndedAnew
        ? { ended }
        : {
            endedChanges: {
              added: ended.filter(({ id }) => !oldEnded.has(id)),
              gone: [...oldEnded.keys()].filter((id) => !newEnded.has(id)),
            },
          }),
  };
}

interface Viewer {
  readonly showsCommands: boolean;
  /** An older app gets whole lists, so what it gets of those that ended stays short. */
  readonly takesChanges: boolean;
}

/** What takes turns on this computer, as the files of the `turn` program tell, and its limits. */
export class Turns extends Context.Service<
  Turns,
  {
    readonly counts: Stream.Stream<TurnsCounts>;
    readonly page: (viewer: Viewer) => Stream.Stream<TurnsPageUpdate>;
    readonly stop: (input: TurnsStopInput) => Effect.Effect<void, TurnsControlError>;
    readonly setOff: (input: TurnsSetOffInput) => Effect.Effect<void, TurnsControlError>;
    readonly setLimit: (input: TurnsSetLimitInput) => Effect.Effect<void, TurnsControlError>;
    /** The most memory for all heavy commands together, in bytes. */
    readonly setMemory: (bytes: number | null) => Effect.Effect<void, TurnsControlError>;
  }
>()("t3/moorage/turns/Turns") {}

/** The page for one viewer: whole at first, then what changed. */
const updatesFor = (viewer: Viewer) => (pages: Stream.Stream<TurnsPage>) =>
  pages.pipe(
    Stream.map((page) =>
      viewer.takesChanges ? page : { ...page, ended: page.ended.slice(0, HISTORY_NEWEST) },
    ),
    Stream.map((page) => (viewer.showsCommands ? page : withoutCommands(page))),
    Stream.mapAccum(
      () => null as TurnsPage | null,
      (previous, next) => [next, [changedParts(previous, next, viewer.takesChanges)]] as const,
    ),
    Stream.filter((update) => Object.keys(update).length > 0),
  );

/** For a computer without `turn`. What agents get, and what was ended for memory, shows all the same. */
const unavailable = (
  agents: Effect.Effect<TurnsPage["agents"]>,
  totalMemory: number,
  memoryEnds: Stream.Stream<ReadonlyArray<AgentMemoryEnd>>,
) => {
  const page: Omit<TurnsPage, "agents"> = {
    status: "not-installed",
    off: false,
    total: 0,
    isTotalAutomatic: true,
    kinds: {},
    projects: [],
    limitsKeptBy: null,
    memory: { total: totalMemory, available: 0 },
    commands: [],
    loose: [],
    ended: [],
    memoryEnds: [],
  };
  const refuse = () => Effect.fail(new TurnsControlError({ reason: "not-installed" }));
  return Turns.of({
    counts: Stream.concat(
      Stream.make({ status: page.status, off: page.off, running: 0, waiting: 0 }),
      Stream.never,
    ),
    page: (viewer) =>
      memoryEnds.pipe(
        Stream.mapEffect((ends) =>
          agents.pipe(Effect.map((limits) => ({ ...page, memoryEnds: ends, agents: limits }))),
        ),
        updatesFor(viewer),
      ),
    stop: refuse,
    setOff: refuse,
    setLimit: refuse,
    setMemory: refuse,
  });
};

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const agentScope = yield* AgentScope;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const readTotalMemory = yield* HostProcess.TotalMemoryBytes;
  const totalMemory = readTotalMemory();
  const settings = yield* ServerSettings.ServerSettingsService;
  const processors = NodeOS.availableParallelism();
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const platform = yield* HostProcess.Platform;
  const isInstalled =
    platform === "linux" && (yield* isCommandAvailable("turn", { env: environment }));

  const ownHome = environment.TURN_HOME || undefined;
  const stateFolder = ownHome ?? path.join(homeDirectory, ".local", "state", "turn");
  const configFolder = ownHome ?? path.join(homeDirectory, ".config", "turn");
  const commandsFolder = path.join(stateFolder, "commands");
  const historyFile = path.join(stateFolder, "history.jsonl");
  const offFile = path.join(configFolder, "off");
  const systemGroup = Option.getOrUndefined(yield* userGroup(yield* HostProcess.UserId));
  const agents = settings.getSettings.pipe(
    Effect.map(({ agentMemory }) => agentMemory),
    Effect.orElseSucceed(() => DEFAULT_AGENT_MEMORY),
    Effect.map((setting) => agentMemoryLimits(readTotalMemory(), setting, platform)),
    Effect.map(({ one, all }): TurnsPage["agents"] => ({
      automaticWorkers: agentWorkers(null, processors) ?? processors,
      memory: systemGroup === undefined ? null : { one: one.max, all: all.max },
    })),
  );

  const wake = yield* Queue.sliding<void>(1);
  const wakeUp = Queue.offer(wake, undefined);
  const pageViewers = yield* Ref.make(0);
  const memoryEnds = yield* AgentMemoryEnds.make(wakeUp);
  if (!isInstalled) {
    return unavailable(agents, totalMemory, SubscriptionRef.changes(memoryEnds));
  }
  const limits = yield* TurnLimits.make({
    folder: configFolder,
    isPrivate: ownHome !== undefined,
    onWritten: wakeUp,
  });

  const liveEntries = Effect.fnUntraced(function* (
    line: ReadonlyArray<LineEntry>,
    /** What they used when it was last read. Null when nobody has the page open. */
    figures: Map<string, number> | null,
  ) {
    const found = yield* Effect.forEach(
      line,
      (entry) =>
        Effect.gen(function* () {
          const state = /^\d+ \(turn\) (\S)/.exec(yield* readText(`/proc/${entry.pid}/stat`))?.[1];
          if (state === undefined) {
            // Its place is free only once nothing of it runs any more.
            const events =
              entry.started === null || entry.group === null
                ? ""
                : yield* readText(`${CGROUPS}${entry.group}/cgroup.events`);
            if (!/^populated 1$/m.test(events)) return [];
          }
          let used = figures?.get(entry.id) ?? null;
          if (figures !== null && used === null && entry.group !== null) {
            used = yield* groupMemory(entry.group);
            figures.set(entry.id, used);
          }
          return [
            {
              ...entry,
              paused: state === "T" || state === "t",
              used,
            } satisfies LiveEntry,
          ];
        }),
      { concurrency: 8 },
    );
    return found.flat();
  });

  const knownGroups = limits.groups.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Can't read the projects for the Builds page", { cause }).pipe(
        Effect.as<ReadonlyArray<TurnLimits.ProjectGroup>>([]),
      ),
    ),
  );

  /** Not knowing the projects must not end the page. Changes are refused then all the same. */
  const keeperOf = (read: LimitsRead) => limits.keptBy(read).pipe(Effect.orElseSucceed(() => null));

  const buildPage = (input: {
    readonly off: boolean;
    readonly file: LimitsFile;
    readonly limitsKeptBy: TurnsPage["limitsKeptBy"];
    readonly line: ReadonlyArray<LiveEntry>;
    readonly history: ReadonlyArray<HistoryEntry>;
    readonly loose: ReadonlyArray<LooseProcess & { readonly project: string }>;
    readonly groups: ReadonlyArray<TurnLimits.ProjectGroup>;
    readonly available: number;
    readonly memoryEnds: ReadonlyArray<AgentMemoryEnd>;
    readonly agents: TurnsPage["agents"];
  }): TurnsPage => {
    const { file } = input;
    const groupOf = (folder: string) =>
      input.groups.find(({ folders }) => folders.includes(folder));
    const strangers = [
      ...new Set([
        ...[...input.line, ...input.history].map(({ project }) => project),
        ...file.projects.flatMap(({ folders }) => folders),
      ]),
    ].filter((folder) => groupOf(folder) === undefined);
    const looseFolders = input.loose.flatMap(({ project }) =>
      groupOf(project) === undefined ? [project] : [],
    );
    const strangerNames = namesOfFolders(
      [...new Set([...strangers, ...looseFolders])],
      input.groups.map(({ name }) => name),
    );
    const originOf = (folder: string) => {
      const group = groupOf(folder);
      return {
        projectId: group?.ids[0] ?? null,
        project: group?.name ?? strangerNames.get(folder) ?? folder,
      };
    };
    /** `turn` names those that hold the places by their folders. */
    const namesHolding = (names: ReadonlyArray<string>) => {
      const running = input.line.filter(({ started }) => started !== null);
      return names.map((name) => {
        const at = running.findIndex(({ project }) => path.basename(project) === name);
        const [one] = at < 0 ? [] : running.splice(at, 1);
        return one === undefined ? name : originOf(one.project).project;
      });
    };
    const threadOf = (thread: string | null) =>
      thread?.trim() ? ThreadId.make(thread.trim()) : null;
    const limitsOf = (folders: ReadonlyArray<string>) => {
      const own = file.projects.find(
        (project) =>
          !TurnLimits.isEmpty(project) &&
          project.folders.some((folder) => folders.includes(folder)),
      );
      return { off: own?.off ?? false, total: own?.total ?? null, kinds: own?.kinds ?? {} };
    };
    const byName = (left: TurnProject, right: TurnProject) => left.name.localeCompare(right.name);
    return {
      status: "ok",
      off: input.off,
      total: file.total ?? automaticTotal(processors),
      isTotalAutomatic: file.total === null,
      kinds: file.kinds,
      memoryLimit: file.memory ?? null,
      limitsKeptBy: input.limitsKeptBy,
      projects: [
        ...input.groups
          .filter(({ isArchived }) => !isArchived)
          .map(({ ids, name, submodules, folders }) => ({
            id: ids[0] ?? null,
            name,
            submodules,
            ...limitsOf(folders),
          }))
          .toSorted(byName),
        ...strangers
          .map((folder) => ({
            id: null,
            name: originOf(folder).project,
            submodules: [],
            ...limitsOf([folder]),
          }))
          .toSorted(byName),
      ],
      memory: { total: totalMemory, available: roundTo(input.available, GB / 2) },
      commands: input.line.map((entry): TurnCommand => ({
        ...originOf(entry.project),
        id: entry.id,
        kind: entry.kind,
        program: entry.program || (entry.command.split(" ")[0] ?? ""),
        command: entry.command,
        thread: threadOf(entry.thread),
        asked: entry.asked,
        started: entry.started,
        idle: entry.idle,
        paused: entry.paused,
        inside: entry.inside !== null,
        asks: entry.asks,
        used: entry.used === null ? null : roundUsed(entry.used),
        needs: entry.needs,
        isSmall: entry.isSmall,
        why: entry.why && {
          ...entry.why,
          ...(entry.why.free === undefined ? {} : { free: roundUsed(entry.why.free) }),
          ...(entry.why.running === undefined ? {} : { running: namesHolding(entry.why.running) }),
        },
      })),
      loose: input.loose.map(({ pid, project, thread, program, command, started, used }) => ({
        ...originOf(project),
        pid,
        thread: threadOf(thread),
        program,
        command,
        started,
        used: roundUsed(used),
      })),
      ended: input.history.map(({ project, thread, ...entry }): EndedTurn => ({
        ...entry,
        ...originOf(project),
        thread: threadOf(thread),
      })),
      memoryEnds: input.memoryEnds,
      agents: input.agents,
    };
  };

  /** One reader for everyone who looks, which ends with the last of them. */
  const readPages = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const watched = new Map<
      string,
      { readonly identity: string; readonly scope: Scope.Closeable }
    >();
    /** Made as `turn` makes it, where it isn't there yet or was cleared away. */
    const watch = Effect.fnUntraced(function* (folder: string) {
      yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 });
      const { dev, ino, birthtime } = yield* fileSystem.stat(folder);
      const identity = `${dev}:${Option.getOrNull(ino)}:${Option.getOrNull(birthtime)?.getTime()}`;
      const old = watched.get(folder);
      if (old?.identity === identity) return;
      if (old !== undefined) yield* Scope.close(old.scope, Exit.void);
      const own = yield* Scope.fork(scope);
      const watching = { identity, scope: own };
      watched.set(folder, watching);
      const ready = yield* Deferred.make<void>();
      const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
      yield* fileSystem.watch(folder, { onReady: markReady }).pipe(
        Stream.runForEach(() => wakeUp),
        Effect.catchCause((cause) =>
          Effect.logDebug("Reading the folder of turn on a timer, it can't be watched", { cause }),
        ),
        // Linux may have no watches left, or end one.
        Effect.ensuring(
          Effect.sync(() => {
            if (watched.get(folder) === watching) watched.delete(folder);
            markReady();
          }),
        ),
        Effect.forkIn(own),
      );
      yield* Deferred.await(ready);
    });

    let line: ReadonlyArray<LineEntry> = [];
    const readHistory = makeHistoryReader(historyFile);
    let off = false;
    let read = yield* limits.readAgreed;
    let limitsKeptBy = yield* keeperOf(read);
    const watchedFolders = new Set([commandsFolder, stateFolder, configFolder]);

    const readFiles = Effect.gen(function* () {
      yield* Effect.forEach(watchedFolders, watch).pipe(
        Effect.catch((cause) => Effect.logWarning("Can't watch the folder of turn", { cause })),
      );
      line = yield* readLine(commandsFolder);
      off = yield* fileSystem.exists(offFile).pipe(Effect.orElseSucceed(() => false));
      read = yield* limits.readAgreed;
      limitsKeptBy = yield* keeperOf(read);
    });

    const looseFolders = new Map<string, string>();
    const seen: SeenCommands = new Map();
    let loose: ReadonlyArray<LooseProcess> = [];
    let looseAt = 0;
    /** Much may start and end in a second, and none of that is a reason to read them again. */
    const figures = new Map<string, number>();
    let figuresAt = 0;
    let available = 0;
    const readPage = Effect.gen(function* () {
      const hasPage = (yield* Ref.get(pageViewers)) > 0;
      const now = yield* Clock.currentTimeMillis;
      if (!hasPage || Math.abs(now - figuresAt) >= Duration.toMillis(FIGURES_INTERVAL)) {
        figures.clear();
        figuresAt = hasPage ? now : 0;
        available = hasPage
          ? Number(/^MemAvailable:\s+(\d+)/m.exec(yield* readText("/proc/meminfo"))?.[1] ?? 0) *
            1024
          : 0;
      }
      const live = yield* liveEntries(line, hasPage ? figures : null);
      if (!hasPage) {
        loose = [];
        looseAt = 0;
      } else if (systemGroup !== undefined && Math.abs(now - looseAt) >= LOOSE_INTERVAL_MS) {
        looseAt = now;
        const withoutGroup = live.filter(
          ({ started, group }) => started !== null && group === null,
        );
        loose = yield* readLoose({
          root: `${systemGroup}/app.slice/app-t3code.slice`,
          inLine: new Set(withoutGroup.map(({ pid }) => pid)),
          owned: agentScope.controlGroups,
          seen,
        });
      }
      for (const { folder } of loose) {
        if (!looseFolders.has(folder)) looseFolders.set(folder, (yield* mainFolder(folder)).folder);
      }
      const groups = hasPage ? yield* knownGroups : [];
      /** As `turn` does it: a copy in a folder that is no project belongs to its agent's one. */
      const projectOf = ({ folder, projectId }: LooseProcess) => {
        const own = looseFolders.get(folder) ?? folder;
        if (groups.some(({ folders }) => folders.includes(own))) return own;
        return groups.find(({ ids }) => ids.some((id) => id === projectId))?.folders[0] ?? own;
      };
      const next = buildPage({
        off,
        file: read.limits,
        limitsKeptBy,
        line: live,
        history: hasPage ? yield* readHistory : [],
        loose: loose.map((one) => ({ ...one, project: projectOf(one) })),
        groups,
        available,
        memoryEnds: yield* SubscriptionRef.get(memoryEnds),
        agents: yield* agents,
      });
      return { page: next, isWhole: hasPage };
    });

    yield* readFiles;
    const next = Effect.gen(function* () {
      const hasPage = (yield* Ref.get(pageViewers)) > 0;
      const woken = yield* Queue.take(wake).pipe(
        Effect.timeoutOption(hasPage ? FIGURES_INTERVAL : CHECK_INTERVAL),
      );
      if (Option.isSome(woken)) {
        yield* Effect.sleep(SETTLE);
        yield* Queue.clear(wake);
      }
      if (Option.isSome(woken) || watched.size < watchedFolders.size) yield* readFiles;
      return yield* readPage;
    });
    return Stream.fromEffect(readPage).pipe(Stream.concat(Stream.fromEffectRepeat(next)));
  }).pipe(Effect.provideContext(context));

  const pages = yield* Stream.unwrap(readPages).pipe(
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  const counts = pages.pipe(
    Stream.map((read) => countsOf(read.page)),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  );

  const page: Turns["Service"]["page"] = (viewer) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Ref.update(pageViewers, (viewers) => viewers + 1).pipe(Effect.andThen(wakeUp)),
        () => Ref.update(pageViewers, (viewers) => viewers - 1),
      ).pipe(
        Effect.as(
          pages.pipe(
            Stream.filter((read) => read.isWhole),
            Stream.map((read) => read.page),
            updatesFor(viewer),
          ),
        ),
      ),
    );

  const failed = (cause: unknown) => new TurnsControlError({ reason: "failed", cause });

  const stop: Turns["Service"]["stop"] = Effect.fn("Turns.stop")(function* ({ id }) {
    // `turn` does this itself: it also ends what a dead command left running.
    const output = yield* runner
      .run({ command: "turn", args: ["stop", id], timeout: "20 seconds" })
      .pipe(Effect.mapError(failed));
    if (output.code !== 0) {
      // It gives up after 10 s, and says the same for one that wasn't there.
      const isThere = yield* fileSystem
        .exists(path.join(commandsFolder, `${id}.json`))
        .pipe(Effect.orElseSucceed(() => false));
      return yield* new TurnsControlError({ reason: isThere ? "still-running" : "not-in-line" });
    }
    yield* wakeUp;
  });

  const setOff: Turns["Service"]["setOff"] = Effect.fn("Turns.setOff")(function* ({
    project,
    off,
  }) {
    if (project !== null) return yield* limits.setProjectOff(project, off);
    // Nothing but this file, so that `turn off` in a terminal and this are the same switch.
    yield* (
      off
        ? fileSystem
            .makeDirectory(configFolder, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(offFile, "")))
        : fileSystem.remove(offFile, { force: true })
    ).pipe(Effect.mapError(failed));
    yield* wakeUp;
  });

  return Turns.of({
    counts,
    page,
    stop,
    setOff,
    setLimit: limits.setLimit,
    setMemory: limits.setMemory,
  });
});

export const layer = Layer.effect(Turns, make);
