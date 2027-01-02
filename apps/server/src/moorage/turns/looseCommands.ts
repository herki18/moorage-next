import { AGENT_PROJECT_ENV } from "@t3tools/provider-core/server/ProviderAdapter";
import type { AgentControlGroups } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { heldBytes } from "../agentMemory/linuxAgentMemory.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";

export const CGROUPS = "/sys/fs/cgroup";
export const LARGE_BYTES = 2 * 1024 ** 3;
const COMMAND_LENGTH = 300;
const SHELL = /^(?:ba|z|fi|da|k)?sh$/;
/** Linux counts start times in hundredths of a second for programs, whatever it uses itself. */
const TICKS_PER_SECOND = 100;

export interface LooseProcess {
  readonly pid: number;
  readonly thread: string | null;
  /** That of its agent. */
  readonly projectId: string | null;
  /** Null where the system doesn't tell. */
  readonly folder: string | null;
  readonly program: string;
  readonly command: string;
  readonly started: number;
  readonly used: number;
}

interface Process {
  readonly pid: number;
  readonly parent: number;
  readonly name: string;
  readonly group: string;
  readonly session: string;
  readonly bytes: number;
  /** Memory it may have in common with others. */
  readonly shared: number;
}

/**
 * Of one command among others. Files it only wrote aren't known: the group has those of commands
 * that ended as well. What its programs share is counted once.
 */
const memoryOf = (processes: ReadonlyArray<Process>) =>
  processes.reduce((sum, { bytes }) => sum + bytes, 0) +
  Math.max(0, ...processes.map(({ shared }) => shared));

export const readText = (file: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readFileString(file)),
    Effect.orElseSucceed(() => ""),
  );

/** 0 for one that is gone. */
export const groupMemory = (group: string) =>
  readText(`${CGROUPS}${group}/memory.stat`).pipe(Effect.map(heldBytes));

/** Whether a group can be large at all. This number has the file cache in it, but costs nothing to read. */
const mayBeLarge = (group: string) =>
  readText(`${CGROUPS}${group}/memory.current`).pipe(
    Effect.map((text) => Number(text) >= LARGE_BYTES),
  );

const readProcess = Effect.fnUntraced(function* (pid: string) {
  const text = yield* readText(`/proc/${pid}/status`);
  const value = (name: string) => new RegExp(`^${name}:\\s+(\\S+)`, "m").exec(text)?.[1] ?? "";
  return {
    pid: Number(pid),
    parent: Number(value("PPid")),
    name: value("Name"),
    group: value("NSpgid"),
    session: value("NSsid"),
    bytes: Number(value("RssAnon")) * 1024,
    shared: Number(value("RssShmem")) * 1024,
  } satisfies Process;
});

/** In ticks since the computer started. */
const startOf = (pid: number) =>
  readText(`/proc/${pid}/stat`).pipe(
    Effect.map((stat) => Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? 0)),
  );

/**
 * Each command an agent or terminal starts has a session of its own, or at least a process group,
 * also when the program that started it is gone. Whatever shares both with the agent is the agent.
 */
const commandsOf = Effect.fnUntraced(function* (processes: ReadonlyArray<Process>) {
  const pids = new Set(processes.map(({ pid }) => pid));
  const starters = yield* Effect.forEach(
    processes.filter(({ parent }) => !pids.has(parent)),
    (process) => startOf(process.pid).pipe(Effect.map((start) => ({ process, start }))),
  );
  const agent = starters.toSorted((left, right) => left.start - right.start)[0]?.process;
  return Map.groupBy(
    processes.filter(({ session, group }) => session !== agent?.session || group !== agent.group),
    ({ session, group }) => (session === agent?.session ? group : session),
  );
});

/** What stays the same for a command as long as it runs, by its process and when that started. */
export type SeenCommands = Map<string, Omit<LooseProcess, "used">>;

const describe = Effect.fnUntraced(function* (
  processes: ReadonlyArray<Process>,
  used: number,
  owner: string | undefined,
  seen: SeenCommands,
) {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  // From the largest one up to what was typed, but not to the shell around it.
  let shown = processes.reduce((left, right) => (right.bytes > left.bytes ? right : left));
  for (
    let next = byPid.get(shown.parent);
    next !== undefined && !SHELL.test(next.name);
    next = byPid.get(next.parent)
  ) {
    shown = next;
  }
  const { pid } = shown;
  const start = yield* startOf(pid);
  const key = `${pid} ${start}`;
  const known = seen.get(key);
  if (known !== undefined) return { ...known, used };
  const fileSystem = yield* FileSystem.FileSystem;
  const words = (yield* readText(`/proc/${pid}/cmdline`))
    .split("\0")
    .map((word) => (word.startsWith("/") ? word.slice(word.lastIndexOf("/") + 1) : word));
  const environment = (yield* readText(`/proc/${pid}/environ`)).split("\0");
  const valueOf = (name: string) =>
    environment.find((variable) => variable.startsWith(`${name}=`))?.slice(name.length + 1) || null;
  const bootedAt = Number(/^btime (\d+)$/m.exec(yield* readText("/proc/stat"))?.[1] ?? 0);
  const found = {
    pid,
    thread: owner ?? valueOf(AGENT_THREAD_ENV),
    projectId: valueOf(AGENT_PROJECT_ENV),
    folder: yield* fileSystem.readLink(`/proc/${pid}/cwd`).pipe(Effect.orElseSucceed(() => "")),
    program: words[0]?.split(" ")[0] || shown.name,
    command: words.join(" ").trim().slice(0, COMMAND_LENGTH) || shown.name,
    started: Math.floor(bootedAt + start / TICKS_PER_SECOND),
  };
  seen.set(key, found);
  return { ...found, used };
});

/** The groups with something large below `group`. A small one is not looked into. */
const largeScopes: (
  group: string,
) => Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (group) {
    if (!(yield* mayBeLarge(group)) || (yield* groupMemory(group)) < LARGE_BYTES) return [];
    if (group.endsWith(".scope")) return [group];
    const fileSystem = yield* FileSystem.FileSystem;
    const names = yield* fileSystem
      .readDirectory(`${CGROUPS}${group}`)
      .pipe(Effect.orElseSucceed(() => []));
    const below = names.filter(
      (name) => /\.(?:slice|scope)$/.test(name) && !/^(?:turn-|app-t3code-turn\.)/.test(name),
    );
    return (yield* Effect.forEach(below, (name) => largeScopes(`${group}/${name}`))).flat();
  },
);

/**
 * Large commands that agents and terminals started without `turn`, from the system's own groups:
 * the process tree misses work whose starter is gone. `inLine` are the programs of commands that
 * have a turn, but no group of their own.
 */
export const readLoose = Effect.fnUntraced(function* (input: {
  /** The group that holds those of all servers on this computer. */
  readonly root: string;
  readonly inLine: ReadonlySet<number>;
  readonly owned: Effect.Effect<AgentControlGroups | undefined>;
  readonly seen: SeenCommands;
}) {
  const scopes = yield* largeScopes(input.root);
  if (scopes.length === 0) return [];
  // Asked only now: before the first agent it has to start a program to find out.
  const owners = new Map(
    (yield* input.owned)?.scopes.map(({ path, threadId }) => [path, threadId] as const),
  );
  const found = yield* Effect.forEach(scopes, (scope) =>
    Effect.gen(function* () {
      const pids = (yield* readText(`${CGROUPS}${scope}/cgroup.procs`)).split("\n");
      const processes = yield* Effect.forEach(
        pids.filter((pid) => pid !== ""),
        readProcess,
      );
      // One that an agent made with `systemd-run` holds nothing but the command.
      const isStarters = scope.slice(scope.lastIndexOf("/") + 1).startsWith("t3code-");
      const commands = isStarters
        ? [...(yield* commandsOf(processes)).values()].map((command) => ({
            command,
            used: memoryOf(command),
          }))
        : [{ command: processes, used: yield* groupMemory(scope) }];
      const large = commands.filter(
        ({ command, used }) =>
          command.length > 0 &&
          used >= LARGE_BYTES &&
          !command.some(({ pid }) => input.inLine.has(pid)),
      );
      return yield* Effect.forEach(large, ({ command, used }) =>
        describe(command, used, owners.get(scope), input.seen),
      );
    }),
  );
  return found
    .flat()
    .toSorted((left, right) => left.started - right.started || left.pid - right.pid);
});

/** The group of the user's own systemd, if this computer has one. */
export const userGroup = Effect.fnUntraced(function* (userId: number | undefined) {
  if (userId === undefined) return Option.none<string>();
  const group = `/user.slice/user-${userId}.slice/user@${userId}.service`;
  const events = yield* readText(`${CGROUPS}${group}/cgroup.events`);
  return events === "" ? Option.none<string>() : Option.some(group);
});
