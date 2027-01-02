import * as NodeModule from "node:module";

import { KERNEL32, type WindowsLaunch } from "../../process/windowsLaunches.ts";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const NTDLL = "t3-ntdll";
// AssignProcessToJobObject needs the first two rights; reading times, name and exit code the third.
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x0010_0000;
const JOB_OBJECT_QUERY = 0x0004;
const JOIN_RIGHTS = PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
const STILL_ACTIVE = 259;
// PROCESS_BASIC_INFORMATION on 64-bit Windows: InheritedFromUniqueProcessId at 40.
const PROCESS_BASIC_INFORMATION = 0;
const PROCESS_BASIC_INFORMATION_SIZE = 48;
const PARENT_PID_OFFSET = 40;
const PROCESS_PATH_CHARS = 1024;

// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows: LimitFlags at 16, JobMemoryLimit at 120.
const EXTENDED_LIMITS = 9;
const EXTENDED_LIMITS_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
const JOB_MEMORY_LIMIT_OFFSET = 120;
// Without a BREAKAWAY flag nothing that an agent starts can leave.
const LIMIT_JOB_MEMORY = 0x200;
const LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_ID_LIST = 3;
const COMPLETION_PORT = 7;
const MEMORY_USAGE = 28;

const MESSAGE_ACTIVE_PROCESS_ZERO = 4;
const MESSAGE_NEW_PROCESS = 6;
const MESSAGE_EXIT_PROCESS = 7;
const MESSAGE_ABNORMAL_EXIT_PROCESS = 8;
const MESSAGE_JOB_MEMORY_LIMIT = 10;
// OVERLAPPED_ENTRY: the job's key at 0, the pid at 8, the message at 24.
const PORT_ENTRY_SIZE = 32;
const PORT_ENTRIES = 256;

const ALL_AGENTS_KEY = 1;

// PROCESS_MEMORY_COUNTERS_EX on 64-bit Windows: PeakWorkingSetSize at 8, PrivateUsage, what it has
// reserved, at 72.
const PROCESS_MEMORY_SIZE = 80;
const PEAK_WORKING_SET_OFFSET = 8;
const PRIVATE_USAGE_OFFSET = 72;
// What GetPackageFullName answers for a program of an installed package when asked for a length.
const ERROR_INSUFFICIENT_BUFFER = 122;
// ProcessCommandLineInformation: the text follows a UNICODE_STRING, whose length in bytes is at 0.
const PROCESS_COMMAND_LINE = 60;
const COMMAND_LINE_OFFSET = 16;
const COMMAND_LINE_SIZE = COMMAND_LINE_OFFSET + 65_536;
// MEMORYSTATUSEX: ullAvailPhys at 16.
const MEMORY_STATUS_SIZE = 64;
const FREE_MEMORY_OFFSET = 16;
/** As on Linux after such an end, so agents know it. Git Bash calls STATUS_NO_MEMORY a bus error. */
const ENDED_FOR_MEMORY = 137;

/**
 * Node enters a job of its own when it starts its first program, 30 ms and more after its launch.
 * It can't join the shared job then, or takes all agents into its own, which ends with it.
 */
const STARTED_NOTHING_MS = 25;
const FILETIME_UNIX_EPOCH_MS = 11_644_473_600_000;
const unixMillis = (fileTime: bigint) => Number(fileTime / 10_000n) - FILETIME_UNIX_EPOCH_MS;

let ffi: typeof import("ffi-rs") | undefined;

const loadFfi = () => {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: KERNEL32, path: "kernel32.dll" });
    loaded.open({ library: NTDLL, path: "ntdll.dll" });
    ffi = loaded;
  }
  return ffi;
};

/** Handles and pointer-sized values are bigints, DWORDs numbers; a buffer is written in place. */
const call = (
  funcName: string,
  params: ReadonlyArray<bigint | number | Buffer>,
  returnsHandle = false,
  library = KERNEL32,
) => {
  const { DataType, load } = loadFfi();
  return load({
    library,
    funcName,
    retType: returnsHandle ? DataType.BigInt : DataType.I32,
    paramsType: params.map((value) =>
      typeof value === "bigint"
        ? DataType.BigInt
        : typeof value === "number"
          ? DataType.U32
          : DataType.U8Array,
    ),
    paramsValue: [...params],
  }) as bigint | number;
};

const succeeds = (funcName: string, params: ReadonlyArray<bigint | number | Buffer>) =>
  call(funcName, params) !== 0;

const close = (handle: bigint) => void call("CloseHandle", [handle]);

const openProcess = (pid: number, rights: number) => {
  const handle = call("OpenProcess", [rights, 0, pid], true) as bigint;
  return handle === 0n ? undefined : handle;
};

/** Creation time as a FILETIME count. */
const creationTime = (process: bigint) => {
  const created = Buffer.alloc(8);
  const others = [0, 1, 2].map(() => Buffer.alloc(8));
  return succeeds("GetProcessTimes", [process, created, ...others])
    ? created.readBigUInt64LE(0)
    : undefined;
};

const programName = (process: bigint) => {
  const text = Buffer.alloc(PROCESS_PATH_CHARS * 2);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(PROCESS_PATH_CHARS, 0);
  if (!succeeds("QueryFullProcessImageNameW", [process, 0, text, length])) return undefined;
  const path = text.toString("utf16le", 0, length.readUInt32LE(0) * 2);
  return path.slice(path.lastIndexOf("\\") + 1).replace(/\.exe$/i, "") || undefined;
};

/** Windows starts it beside every console program. */
const CONSOLE = "conhost";
const LAUNCHERS = new Set(["cmd", "powershell", "pwsh", "sh", "bash"]);
const LAUNCHER_SCRIPT = /[\\/]np[mx]-cli\.js\b/;

/** Whether it only starts another program and waits for it: a shell, or `npx`. */
const isLauncher = (process: bigint, name: string | undefined) => {
  if (name === undefined) return false;
  if (LAUNCHERS.has(name.toLowerCase())) return true;
  if (name.toLowerCase() !== "node") return false;
  const text = Buffer.alloc(COMMAND_LINE_SIZE);
  const params = [process, PROCESS_COMMAND_LINE, text, text.length, 0n];
  if (call("NtQueryInformationProcess", params, false, NTDLL) !== 0) return false;
  const end = COMMAND_LINE_OFFSET + text.readUInt16LE(0);
  return LAUNCHER_SCRIPT.test(text.toString("utf16le", COMMAND_LINE_OFFSET, end));
};

/** Kept open, so that its exit code can be read once it is gone and Windows can't reuse its pid. */
export interface WindowsProgram {
  readonly name: string | undefined;
  /** A shell or `npx`, so the program meant is the one below it. */
  readonly isLauncher: boolean;
  /** Undefined while it runs. */
  readonly exitCode: () => number | undefined;
  /** Windows has its memory back too. A large program has an exit code well before that. */
  readonly isGone: () => boolean;
  readonly close: () => void;
}

export const openWindowsProgram = (pid: number): WindowsProgram | undefined => {
  const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE);
  if (process === undefined) return undefined;
  const name = programName(process);
  return {
    name,
    isLauncher: isLauncher(process, name),
    exitCode: () => {
      const code = Buffer.alloc(4);
      if (!succeeds("GetExitCodeProcess", [process, code])) return undefined;
      const value = code.readUInt32LE(0);
      return value === STILL_ACTIVE ? undefined : value;
    },
    isGone: () => call("WaitForSingleObject", [process, 0]) === 0,
    close: () => close(process),
  };
};

const memoryOf = (process: bigint) => {
  const memory = Buffer.alloc(PROCESS_MEMORY_SIZE);
  if (!succeeds("K32GetProcessMemoryInfo", [process, memory, memory.length])) {
    return { reserved: 0, inUse: 0 };
  }
  const reserved = Number(memory.readBigUInt64LE(PRIVATE_USAGE_OFFSET));
  const peak = Number(memory.readBigUInt64LE(PEAK_WORKING_SET_OFFSET));
  return { reserved, inUse: Math.min(reserved, peak) };
};

const isPackaged = (process: bigint) =>
  call("GetPackageFullName", [process, Buffer.alloc(4), 0n]) === ERROR_INSUFFICIENT_BUFFER;

const freeMemory = () => {
  const status = Buffer.alloc(MEMORY_STATUS_SIZE);
  status.writeUInt32LE(MEMORY_STATUS_SIZE, 0);
  return succeeds("GlobalMemoryStatusEx", [status])
    ? Number(status.readBigUInt64LE(FREE_MEMORY_OFFSET))
    : undefined;
};

const allPids = () => {
  for (let capacity = 2048; ; capacity *= 2) {
    const pids = Buffer.alloc(capacity * 4);
    const written = Buffer.alloc(4);
    if (!succeeds("K32EnumProcesses", [pids, pids.length, written])) return [];
    const count = written.readUInt32LE(0) / 4;
    if (count === capacity) continue;
    return Array.from({ length: count }, (_, index) => pids.readUInt32LE(index * 4));
  }
};

const parentPid = (process: bigint) => {
  const information = Buffer.alloc(PROCESS_BASIC_INFORMATION_SIZE);
  const params = [process, PROCESS_BASIC_INFORMATION, information, information.length, 0n];
  return call("NtQueryInformationProcess", params, false, NTDLL) === 0
    ? Number(information.readBigUInt64LE(PARENT_PID_OFFSET))
    : undefined;
};

const isInJob = (process: bigint, job: bigint) => {
  const result = Buffer.alloc(4);
  return succeeds("IsProcessInJob", [process, job, result]) && result.readUInt32LE(0) !== 0;
};

/** Joining a job inside others joins those too. */
const join = (job: bigint, process: bigint) =>
  isInJob(process, job) || succeeds("AssignProcessToJobObject", [job, process]);

// JobObjectBasicProcessIdList has two DWORD counts followed by pointer-sized process IDs.
const jobPids = (job: bigint) => {
  let capacity = 64;
  while (capacity <= 65536) {
    const buffer = Buffer.alloc(8 + capacity * 8);
    const ok = succeeds("QueryInformationJobObject", [
      job,
      PROCESS_ID_LIST,
      buffer,
      buffer.length,
      0n,
    ]);
    const assigned = buffer.readUInt32LE(0);
    const count = buffer.readUInt32LE(4);
    if (assigned > capacity) {
      capacity = assigned;
      continue;
    }
    if (!ok || count > capacity) break;
    return Array.from({ length: count }, (_, i) => Number(buffer.readBigUInt64LE(8 + i * 8)));
  }
  return [];
};

/**
 * What a `.cmd` shim started before it was held joins too, in passes, as that can start more
 * meanwhile. Windows reuses pids, so a child must be newer than its parent. A snapshot of all
 * processes takes Windows 60 ms and more, so only those newer than the root are looked at.
 */
const joinDescendants = (job: bigint, rootPid: number, rootCreated: bigint) => {
  const createdByPid = new Map([[rootPid, rootCreated]]);
  const newer = new Map<number, { readonly parent: number; readonly created: bigint }>();
  const seen = new Set([rootPid]);
  let isComplete = true;
  for (let grew = true; grew;) {
    grew = false;
    for (const pid of allPids()) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION);
      if (process === undefined) continue;
      const created = creationTime(process);
      if (created !== undefined && created >= rootCreated) {
        const parent = parentPid(process);
        if (parent !== undefined) newer.set(pid, { parent, created });
      }
      close(process);
    }
    for (const [pid, { parent, created }] of newer) {
      const parentCreated = createdByPid.get(parent);
      if (parentCreated === undefined || created < parentCreated) continue;
      newer.delete(pid);
      const child = openProcess(pid, JOIN_RIGHTS);
      if (child === undefined) continue;
      if (creationTime(child) === created) {
        // What it starts from now on is found even when it could not join itself.
        createdByPid.set(pid, created);
        grew = true;
        if (!join(job, child)) isComplete = false;
      }
      close(child);
    }
  }
  return isComplete;
};

/** Ends with its last handle, and has this memory limit, if any. */
const setLimits = (job: bigint, bytes: number | undefined) => {
  const limits = Buffer.alloc(EXTENDED_LIMITS_SIZE);
  const memory = bytes === undefined ? 0 : LIMIT_JOB_MEMORY;
  limits.writeUInt32LE(memory | LIMIT_KILL_ON_JOB_CLOSE, LIMIT_FLAGS_OFFSET);
  limits.writeBigUInt64LE(BigInt(bytes ?? 0), JOB_MEMORY_LIMIT_OFFSET);
  return succeeds("SetInformationJobObject", [job, EXTENDED_LIMITS, limits, limits.length]);
};

const readMemory = (job: bigint) => {
  const limits = Buffer.alloc(EXTENDED_LIMITS_SIZE);
  const usage = Buffer.alloc(16);
  const query = (kind: number, buffer: Buffer) =>
    succeeds("QueryInformationJobObject", [job, kind, buffer, buffer.length, 0n]);
  const limited =
    query(EXTENDED_LIMITS, limits) &&
    (limits.readUInt32LE(LIMIT_FLAGS_OFFSET) & LIMIT_JOB_MEMORY) !== 0;
  return {
    usedBytes: query(MEMORY_USAGE, usage) ? Number(usage.readBigUInt64LE(0)) : 0,
    limitBytes: limited ? Number(limits.readBigUInt64LE(JOB_MEMORY_LIMIT_OFFSET)) : undefined,
  };
};

const readNamedJob = (name: string) => {
  const text = Buffer.from(`${name}\0`, "utf16le");
  const job = call("OpenJobObjectW", [JOB_OBJECT_QUERY, 0, text], true);
  if (typeof job !== "bigint" || job === 0n) return undefined;
  try {
    return { pids: jobPids(job), usedBytes: readMemory(job).usedBytes };
  } finally {
    close(job);
  }
};

/**
 * The jobs of a command of `turn`: the one with this name and, for programs that were in a job of
 * somebody else already, `<name>.1` and on. Each is closed at once: one that ends with its last
 * handle must not live on for this one. Undefined when there is none.
 */
export const readCommandJobs = (name: string) => {
  const own = readNamedJob(name);
  if (own === undefined) return undefined;
  const all = [own];
  for (let at = 1; ; at++) {
    const next = readNamedJob(`${name}.${at}`);
    if (next === undefined) break;
    all.push(next);
  }
  return {
    pids: all.flatMap(({ pids }) => pids),
    usedBytes: all.reduce((sum, { usedBytes }) => sum + usedBytes, 0),
  };
};

/** Name, and the Unix time in seconds at which it started. Undefined for one that is gone. */
export const describeProcess = (pid: number) => {
  const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE);
  if (process === undefined) return undefined;
  try {
    // Windows keeps an ended one as long as somebody has it open.
    if (call("WaitForSingleObject", [process, 0]) === 0) return undefined;
    const name = programName(process);
    const created = creationTime(process);
    if (name === undefined || created === undefined) return undefined;
    return { name, started: Math.floor(unixMillis(created) / 1000) };
  } finally {
    close(process);
  }
};

export interface WindowsKillJob {
  readonly stop: () => void;
}

/**
 * A job for a running process and what it starts, to end them together. An agent's own must hold
 * the process first, to have this one inside it. Undefined when it could not be put in a job.
 */
export function windowsKillJob(pid: number): WindowsKillJob | undefined {
  try {
    const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
    const target = openProcess(pid, JOIN_RIGHTS);
    const created = target === undefined ? undefined : creationTime(target);
    const isHeld = target !== undefined && setLimits(job, undefined) && join(job, target);
    if (target !== undefined) close(target);
    if (!isHeld) {
      close(job);
      return undefined;
    }
    if (created !== undefined) joinDescendants(job, pid, created);
    let ended = false;
    return {
      stop: () => {
        if (ended) return;
        ended = true;
        try {
          call("TerminateJobObject", [job, 1]);
          close(job);
        } catch {}
      },
    };
  } catch {
    return undefined;
  }
}

export interface WindowsJobMemory {
  readonly usedBytes: number;
  readonly limitBytes: number | undefined;
}

export interface WindowsMemoryLimits {
  readonly one: number;
  readonly all: number;
}

export interface WindowsProgramMemory {
  readonly unit: string;
  readonly pid: number;
  /** What a job's limit counts. */
  readonly reserved: number;
  /**
   * Of that, no more than it ever had in the computer's memory: without what it never touched, but
   * with what Windows moved out, as it does when memory runs low.
   */
  readonly inUse: number;
}

export type WindowsJobEvent =
  | {
      /** Windows says so once in a process's life, however often it asks again. */
      readonly type: "refused";
      readonly unit: string;
      readonly pid: number;
      readonly reached: "agent" | "all-agents";
      readonly limitBytes: number | undefined;
      /** Undefined for a process that is gone already. */
      readonly program: WindowsProgram | undefined;
      /** What held the most of that memory, often not the one refused. Undefined when unsure. */
      readonly largest: { readonly name: string; readonly bytes: number } | undefined;
    }
  | { readonly type: "exited"; readonly unit: string; readonly pid: number }
  /** Windows started it for the agent and lets it into no job. */
  | { readonly type: "not-held"; readonly unit: string; readonly program: string };

/**
 * One job for all agents of this server and in it one for each agent, with a memory limit each.
 * What a held process starts joins its job and stays in it after its launching shell exits, so
 * ending the job also ends background work no tree kill reaches. The server holds the only handles
 * and no child inherits them: however it ends, Windows closes them and ends everything in the jobs.
 */
export interface WindowsJobs {
  /** The jobs for a process that is about to start; `hold` confirms it. */
  readonly prepare: (unit: string) => WindowsLaunch | undefined;
  /**
   * Puts a running process and what it has started so far in the unit's job, and says whether it was
   * there from its start.
   */
  readonly hold: (unit: string, pid: number, now: number) => "early" | "late" | "not-in-all";
  readonly stop: (unit: string) => void;
  readonly pids: (unit: string) => ReadonlyArray<number>;
  /** Counts at once for running agents too. False when Windows refused some of it. */
  readonly setLimits: (limits: WindowsMemoryLimits) => boolean;
  readonly memory: () => {
    readonly all: WindowsJobMemory;
    readonly units: ReadonlyArray<WindowsJobMemory & { readonly unit: string }>;
  };
  /** Free on the whole computer. */
  readonly freeBytes: () => number | undefined;
  readonly programs: () => ReadonlyArray<WindowsProgramMemory>;
  /** The first program that this one of the unit started, of those that run. */
  readonly childOf: (unit: string, pid: number) => number | undefined;
  /** Ends one program of the unit, as one that ran out of memory. */
  readonly end: (unit: string, pid: number) => boolean;
  /** Names of running programs that agents started and that Windows lets into no job. */
  readonly notHeld: () => ReadonlyArray<string>;
  /** What happened since the last call, in order. Also holds what Windows started for an agent. */
  readonly events: () => ReadonlyArray<WindowsJobEvent>;
  readonly close: () => void;
}

interface Unit {
  readonly job: bigint;
  readonly key: number;
  /**
   * By key, a job for each program that Windows started on behalf of the agent, such as Python from
   * the Microsoft Store. Windows has those in a job of their own, so they can't join the agent's.
   */
  readonly outside: Map<number, bigint>;
  isHeld: boolean;
  /** Its agent runs, though the server may still have to hear of it. */
  hasStarted: boolean;
  /** Starts that may still join. Windows could give a closed job's handle to the next one. */
  launching: number;
  isStopped: boolean;
}

interface Member {
  readonly unit: string;
  /** Open, so that Windows can't reuse the pid. Undefined if it was gone when it was looked at. */
  readonly process: bigint | undefined;
}

/** Undefined where this computer has no such jobs. */
export function openWindowsJobs(initial: WindowsMemoryLimits): WindowsJobs | undefined {
  let limits = initial;
  const units = new Map<string, Unit>();
  const unitByKey = new Map<number, string>();
  /** What runs in the units' jobs, and what ended there up to one look ago. */
  const members = new Map<number, Member>();
  let endedMembers = new Set<number>();
  const notHeld = new Map<number, string>();
  let seenPids = new Set<number>();
  let lastKey = ALL_AGENTS_KEY;
  let isClosed = false;

  const createJob = (bytes: number, port: bigint, key: number) => {
    const job = call("CreateJobObjectW", [0n, 0n], true) as bigint;
    if (job === 0n) return undefined;
    const association = Buffer.alloc(16);
    association.writeBigUInt64LE(BigInt(key), 0);
    association.writeBigInt64LE(port, 8);
    if (
      setLimits(job, bytes) &&
      succeeds("SetInformationJobObject", [job, COMPLETION_PORT, association, association.length])
    ) {
      return job;
    }
    close(job);
    return undefined;
  };

  let port: bigint;
  let all: bigint;
  try {
    port = call("CreateIoCompletionPort", [-1n, 0n, 0n, 1], true) as bigint;
    if (port === 0n) return undefined;
    const job = createJob(limits.all, port, ALL_AGENTS_KEY);
    if (job === undefined) {
      close(port);
      return undefined;
    }
    all = job;
  } catch {
    return undefined;
  }

  const forget = (pid: number) => {
    const process = members.get(pid)?.process;
    if (process !== undefined) close(process);
    members.delete(pid);
  };

  /** Ends what is in it, and with the last handle also what joined since. */
  const end = (opened: Unit) => {
    opened.isStopped = true;
    for (const job of opened.outside.values()) {
      call("TerminateJobObject", [job, 1]);
      close(job);
    }
    call("TerminateJobObject", [opened.job, 1]);
    if (opened.launching === 0) close(opened.job);
  };

  const stop = (unit: string) => {
    const opened = units.get(unit);
    if (opened === undefined) return;
    units.delete(unit);
    for (const key of [opened.key, ...opened.outside.keys()]) unitByKey.delete(key);
    for (const [pid, member] of members) if (member.unit === unit) forget(pid);
    try {
      end(opened);
    } catch {}
  };

  const openUnit = (unit: string) => {
    const existing = units.get(unit);
    if (existing !== undefined) return existing;
    const key = ++lastKey;
    const job = createJob(limits.one, port, key);
    if (job === undefined) return undefined;
    const opened: Unit = {
      job,
      key,
      outside: new Map(),
      isHeld: false,
      hasStarted: false,
      launching: 0,
      isStopped: false,
    };
    units.set(unit, opened);
    unitByKey.set(key, unit);
    return opened;
  };

  const readPort = () => {
    const messages: Array<{ key: number; pid: number; message: number }> = [];
    const entries = Buffer.alloc(PORT_ENTRY_SIZE * PORT_ENTRIES);
    const removed = Buffer.alloc(4);
    while (
      succeeds("GetQueuedCompletionStatusEx", [port, entries, PORT_ENTRIES, removed, 0, 0]) &&
      removed.readUInt32LE(0) > 0
    ) {
      for (let index = 0; index < removed.readUInt32LE(0); index++) {
        const offset = index * PORT_ENTRY_SIZE;
        messages.push({
          key: Number(entries.readBigUInt64LE(offset)),
          pid: Number(entries.readBigUInt64LE(offset + 8)),
          message: entries.readUInt32LE(offset + 24),
        });
      }
    }
    return messages;
  };

  const jobsOf = ({ job, outside }: Unit) => [job, ...outside.values()];
  const usedBytes = (unit: Unit) =>
    jobsOf(unit).reduce((sum, job) => sum + readMemory(job).usedBytes, 0);

  /** Read in one go for a batch of refusals, as it asks every program. */
  const programs = () =>
    [...units].flatMap(([unit, opened]) =>
      jobsOf(opened)
        .flatMap(jobPids)
        .flatMap((pid): ReadonlyArray<WindowsProgramMemory> => {
          const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION);
          if (process === undefined) return [];
          const memory = memoryOf(process);
          close(process);
          return [{ unit, pid, ...memory }];
        }),
    );

  const largestOf = (
    held: ReadonlyArray<WindowsProgramMemory>,
    refusedPid: number,
    limitBytes: number | undefined,
  ) => {
    if (held.length === 0) return undefined;
    const { pid, reserved: bytes } = held.reduce((most, one) =>
      one.reserved > most.reserved ? one : most,
    );
    // The refused one may be gone already, and have held more.
    const isSure = held.some((one) => one.pid === refusedPid) || bytes * 2 >= (limitBytes ?? 0);
    const process = isSure ? openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION) : undefined;
    if (process === undefined) return undefined;
    const name = programName(process);
    close(process);
    return name === undefined ? undefined : { name, bytes };
  };

  const isInUnit = (process: bigint, opened: Unit) =>
    jobsOf(opened).some((job) => isInJob(process, job));

  /**
   * Whether the member started it, and not a stranger that had the same pid before or since. One
   * that was gone at once can't tell. Then only a program of an installed package counts, as only
   * those start outside the job of what starts them.
   */
  const isStartedBy = (
    member: Member,
    process: bigint,
    created: bigint,
    isParentRunning: boolean,
  ) => {
    if (member.process === undefined) return !isParentRunning && isPackaged(process);
    const parentCreated = creationTime(member.process);
    return parentCreated !== undefined && parentCreated <= created;
  };

  const remember = (unit: string, opened: Unit, pid: number) => {
    forget(pid);
    endedMembers.delete(pid);
    const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION);
    const isIts = process !== undefined && isInUnit(process, opened);
    if (process !== undefined && !isIts) close(process);
    members.set(pid, { unit, process: isIts ? process : undefined });
  };

  const holdOutside = (unit: string, opened: Unit, pid: number, created: bigint) => {
    const key = ++lastKey;
    const job = createJob(limits.one, port, key);
    const target = openProcess(pid, JOIN_RIGHTS);
    const isHeld =
      job !== undefined &&
      target !== undefined &&
      creationTime(target) === created &&
      join(job, target);
    if (target !== undefined) close(target);
    if (!isHeld) {
      if (job !== undefined) close(job);
      return false;
    }
    opened.outside.set(key, job);
    unitByKey.set(key, unit);
    joinDescendants(job, pid, created);
    return true;
  };

  /** Windows reports nothing about them, but gives them the agent's process as their parent. */
  const findOutside = (pids: ReadonlyArray<number>) => {
    const found: Array<WindowsJobEvent> = [];
    const running = new Set(pids);
    for (const pid of notHeld.keys()) if (!running.has(pid)) notHeld.delete(pid);
    for (const pid of pids) {
      if (seenPids.has(pid) || members.has(pid)) continue;
      const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION);
      if (process === undefined) continue;
      const parent = parentPid(process);
      const member = parent === undefined ? undefined : members.get(parent);
      const unit = member?.unit;
      const opened = unit === undefined ? undefined : units.get(unit);
      const created = opened === undefined ? undefined : creationTime(process);
      if (
        parent !== undefined &&
        unit !== undefined &&
        opened !== undefined &&
        created !== undefined &&
        member !== undefined &&
        isStartedBy(member, process, created, running.has(parent)) &&
        !isInUnit(process, opened) &&
        !holdOutside(unit, opened, pid, created)
      ) {
        const program = programName(process) ?? String(pid);
        notHeld.set(pid, program);
        found.push({ type: "not-held", unit, program });
      }
      close(process);
    }
    seenPids = running;
    return found;
  };

  return {
    prepare: (unit) => {
      try {
        const opened = isClosed ? undefined : openUnit(unit);
        if (opened === undefined) return undefined;
        opened.launching += 1;
        return {
          jobs: [all, opened.job],
          settled: (isStarted) => {
            opened.launching -= 1;
            if (isStarted) opened.hasStarted = true;
            if (opened.launching > 0) return;
            if (opened.isStopped) close(opened.job);
            else if (!opened.hasStarted && !opened.isHeld) stop(unit);
          },
        };
      } catch {
        return undefined;
      }
    },
    hold: (unit, pid, now) => {
      if (isClosed) return "not-in-all";
      try {
        const target = openProcess(pid, JOIN_RIGHTS);
        if (target === undefined) return "not-in-all";
        try {
          const opened = openUnit(unit);
          const created = creationTime(target);
          if (opened === undefined || created === undefined) return "not-in-all";
          // It joined as it started, so what it started since did too.
          const isThere = isInJob(target, opened.job);
          if (!isThere) {
            // `all` first: that is what makes the agent's job a part of it.
            if (now - unixMillis(created) < STARTED_NOTHING_MS) join(all, target);
            if (!join(opened.job, target)) return "not-in-all";
          }
          opened.isHeld = true;
          const isComplete = isThere || joinDescendants(opened.job, pid, created);
          if (!isComplete || !isInJob(target, all)) return "not-in-all";
          return isThere ? "early" : "late";
        } finally {
          close(target);
        }
      } catch {
        return "not-in-all";
      }
    },
    stop,
    pids: (unit) => {
      const held = units.get(unit);
      return held === undefined ? [] : jobsOf(held).flatMap(jobPids);
    },
    setLimits: (next) => {
      limits = next;
      // Every job is told, also after one refused.
      const results = [
        setLimits(all, next.all),
        ...[...units.values()].flatMap(jobsOf).map((job) => setLimits(job, next.one)),
      ];
      return results.every(Boolean);
    },
    memory: () => {
      const { usedBytes: inAll, limitBytes } = readMemory(all);
      const outside = [...units.values()].flatMap((unit) => [...unit.outside.values()]);
      return {
        all: {
          usedBytes: outside.reduce((sum, job) => sum + readMemory(job).usedBytes, inAll),
          limitBytes,
        },
        units: [...units].flatMap(([unit, opened]) =>
          opened.isHeld ? [{ unit, ...readMemory(opened.job), usedBytes: usedBytes(opened) }] : [],
        ),
      };
    },
    freeBytes: freeMemory,
    programs,
    childOf: (unit, parent) => {
      const opened = units.get(unit);
      let first: { readonly pid: number; readonly created: bigint } | undefined;
      for (const pid of opened === undefined ? [] : jobsOf(opened).flatMap(jobPids)) {
        const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION);
        if (process === undefined) continue;
        const created = parentPid(process) === parent ? creationTime(process) : undefined;
        if (
          created !== undefined &&
          (first === undefined || created < first.created) &&
          programName(process) !== CONSOLE
        ) {
          first = { pid, created };
        }
        close(process);
      }
      return first?.pid;
    },
    end: (unit, pid) => {
      const opened = units.get(unit);
      const process = openProcess(pid, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION);
      if (process === undefined) return false;
      // Windows may have given the pid to another program since.
      const isIts = opened !== undefined && isInUnit(process, opened);
      const isEnded = isIts && succeeds("TerminateProcess", [process, ENDED_FOR_MEMORY]);
      close(process);
      return isEnded;
    },
    notHeld: () => [...new Set(notHeld.values())],
    events: () => {
      if (isClosed) return [];
      // Before the messages: those about the parents of these are there by then.
      const pids = members.size === 0 ? [] : allPids();
      const exited = new Set<number>();
      let held: ReadonlyArray<WindowsProgramMemory> | undefined;
      const events = readPort().flatMap(({ key, pid, message }): ReadonlyArray<WindowsJobEvent> => {
        const unit = unitByKey.get(key);
        const opened = unit === undefined ? undefined : units.get(unit);
        switch (message) {
          case MESSAGE_NEW_PROCESS:
            if (unit !== undefined && opened !== undefined) remember(unit, opened, pid);
            exited.delete(pid);
            return [];
          case MESSAGE_ACTIVE_PROCESS_ZERO: {
            const job = opened?.outside.get(key);
            if (job === undefined) return [];
            opened?.outside.delete(key);
            unitByKey.delete(key);
            close(job);
            return [];
          }
          case MESSAGE_EXIT_PROCESS:
          case MESSAGE_ABNORMAL_EXIT_PROCESS:
            // The job around it reports the same exit.
            if (unit === undefined) return [];
            exited.add(pid);
            return [{ type: "exited", unit, pid }];
          case MESSAGE_JOB_MEMORY_LIMIT: {
            const owner = unit ?? members.get(pid)?.unit;
            if (owner === undefined) return [];
            const job = opened === undefined ? all : (opened.outside.get(key) ?? opened.job);
            const { limitBytes } = readMemory(job);
            const pidsInJob = new Set(jobPids(job));
            held ??= programs();
            return [
              {
                type: "refused",
                unit: owner,
                pid,
                reached: unit === undefined ? "all-agents" : "agent",
                limitBytes,
                program: openWindowsProgram(pid),
                largest: largestOf(
                  held.filter((one) => pidsInJob.has(one.pid)),
                  pid,
                  limitBytes,
                ),
              },
            ];
          }
          default:
            return [];
        }
      });
      const outside = pids.length > 0 ? findOutside(pids) : [];
      // Not those of this look: what one started right before its end can still be missing in `pids`.
      for (const pid of endedMembers) forget(pid);
      endedMembers = exited;
      return [...events, ...outside];
    },
    close: () => {
      if (isClosed) return;
      isClosed = true;
      for (const unit of units.keys()) stop(unit);
      close(all);
      close(port);
    },
  };
}
