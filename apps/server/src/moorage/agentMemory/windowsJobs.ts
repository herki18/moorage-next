import * as NodeModule from "node:module";

import { KERNEL32, type WindowsLaunch } from "../../process/windowsLaunches.ts";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const NTDLL = "t3-ntdll";
// AssignProcessToJobObject needs the first two rights; reading times, name and exit code the third.
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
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

const MESSAGE_NEW_PROCESS = 6;
const MESSAGE_EXIT_PROCESS = 7;
const MESSAGE_ABNORMAL_EXIT_PROCESS = 8;
const MESSAGE_JOB_MEMORY_LIMIT = 10;
// OVERLAPPED_ENTRY: the job's key at 0, the pid at 8, the message at 24.
const PORT_ENTRY_SIZE = 32;
const PORT_ENTRIES = 256;

const ALL_AGENTS_KEY = 1;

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

/** Kept open, so that its exit code can be read once it is gone and Windows can't reuse its pid. */
export interface WindowsProgram {
  readonly name: string | undefined;
  /** Undefined while it runs. */
  readonly exitCode: () => number | undefined;
  readonly close: () => void;
}

export const openWindowsProgram = (pid: number): WindowsProgram | undefined => {
  const process = openProcess(pid, PROCESS_QUERY_LIMITED_INFORMATION);
  if (process === undefined) return undefined;
  return {
    name: programName(process),
    exitCode: () => {
      const code = Buffer.alloc(4);
      if (!succeeds("GetExitCodeProcess", [process, code])) return undefined;
      const value = code.readUInt32LE(0);
      return value === STILL_ACTIVE ? undefined : value;
    },
    close: () => close(process),
  };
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
    }
  | { readonly type: "exited"; readonly unit: string; readonly pid: number };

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
  /** What happened since the last call, in order. */
  readonly events: () => ReadonlyArray<WindowsJobEvent>;
  readonly close: () => void;
}

interface Unit {
  readonly job: bigint;
  readonly key: number;
  isHeld: boolean;
  /** Its agent runs, though the server may still have to hear of it. */
  hasStarted: boolean;
  /** Starts that may still join. Windows could give a closed job's handle to the next one. */
  launching: number;
  isStopped: boolean;
}

/** Undefined where this computer has no such jobs. */
export function openWindowsJobs(initial: WindowsMemoryLimits): WindowsJobs | undefined {
  let limits = initial;
  const units = new Map<string, Unit>();
  const unitByKey = new Map<number, string>();
  /** A refusal by the limit for all agents names only the process. */
  const unitByPid = new Map<number, string>();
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

  /** Ends what is in it, and with the last handle also what joined since. */
  const end = (opened: Unit) => {
    opened.isStopped = true;
    call("TerminateJobObject", [opened.job, 1]);
    if (opened.launching === 0) close(opened.job);
  };

  const stop = (unit: string) => {
    const opened = units.get(unit);
    if (opened === undefined) return;
    units.delete(unit);
    unitByKey.delete(opened.key);
    for (const [pid, owner] of unitByPid) if (owner === unit) unitByPid.delete(pid);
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
      return held === undefined ? [] : jobPids(held.job);
    },
    setLimits: (next) => {
      limits = next;
      // Every job is told, also after one refused.
      const results = [
        setLimits(all, next.all),
        ...[...units.values()].map(({ job }) => setLimits(job, next.one)),
      ];
      return results.every(Boolean);
    },
    memory: () => ({
      all: readMemory(all),
      units: [...units].flatMap(([unit, { job, isHeld }]) =>
        isHeld ? [{ unit, ...readMemory(job) }] : [],
      ),
    }),
    events: () =>
      (isClosed ? [] : readPort()).flatMap(
        ({ key, pid, message }): ReadonlyArray<WindowsJobEvent> => {
          const unit = unitByKey.get(key);
          switch (message) {
            case MESSAGE_NEW_PROCESS:
              if (unit !== undefined) unitByPid.set(pid, unit);
              return [];
            case MESSAGE_EXIT_PROCESS:
            case MESSAGE_ABNORMAL_EXIT_PROCESS:
              // The job around it reports the same exit.
              if (unit === undefined) return [];
              unitByPid.delete(pid);
              return [{ type: "exited", unit, pid }];
            case MESSAGE_JOB_MEMORY_LIMIT: {
              const owner = unit ?? unitByPid.get(pid);
              if (owner === undefined) return [];
              const job = unit === undefined ? all : units.get(unit)!.job;
              return [
                {
                  type: "refused",
                  unit: owner,
                  pid,
                  reached: unit === undefined ? "all-agents" : "agent",
                  limitBytes: readMemory(job).limitBytes,
                  program: openWindowsProgram(pid),
                },
              ];
            }
            default:
              return [];
          }
        },
      ),
    close: () => {
      if (isClosed) return;
      isClosed = true;
      for (const unit of units.keys()) stop(unit);
      close(all);
      close(port);
    },
  };
}
