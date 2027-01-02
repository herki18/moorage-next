import type { AgentMemorySetting } from "@t3tools/contracts/moorageMemory";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export interface AgentProcess {
  readonly agent: string;
  readonly threadId?: string | undefined;
  readonly registeredAt: number;
}

export interface AgentProgram {
  readonly pid: number;
  readonly agent: string;
  /** Undefined for an agent several threads share. */
  readonly threadId: string | undefined;
  readonly projectId: string | undefined;
  /** What the limits count. */
  readonly usedBytes: number;
}

/** Processes that were ended for memory. The agent that started them carried on, unless `agentEnded`. */
export interface AgentMemoryKill {
  readonly unit: string;
  /** What launched the scope, such as `claude` or `codex`. */
  readonly agent: string;
  /** Undefined for a process several threads share. */
  readonly threadId: string | undefined;
  /** For such a process: the provider sessions it serves, or the instance if it serves all of that. */
  readonly serves?: ReadonlyArray<string> | undefined;
  readonly count: number;
  /** All such kills in this scope so far. */
  readonly total: number;
  /** Whose memory was full: this agent's, that of all its server's agents together, or the whole computer's. */
  readonly reached: "agent" | "all-agents" | "computer";
  readonly limitBytes: number | undefined;
  /**
   * What the system calls the program it ended, such as `node`, where it tells. On Windows the one
   * that held the most memory, as the one that was refused more may be a small one.
   */
  readonly program?: string | undefined;
  /** The agent itself was ended, not just a command of it. */
  readonly agentEnded?: boolean | undefined;
  /** Only a command was ended, but its agent has exited by itself since: nobody is left to tell. */
  readonly agentExited?: boolean | undefined;
}

export interface AgentMemoryFigures {
  /** Memory that can't be dropped: without the file cache, where the system tells them apart. */
  readonly usedBytes: number;
  /** Moved out to disk. Undefined where the system doesn't tell. */
  readonly swapBytes: number | undefined;
  /** The limit the system holds it to now, whatever the setting says. Undefined for none. */
  readonly limitBytes: number | undefined;
}

export interface AgentMemoryUse {
  /** All that shares the limit for all agents, so the owner's terminals where they do. */
  readonly all: AgentMemoryFigures;
  /** One for each running agent process, with everything it started. */
  readonly agents: ReadonlyArray<
    AgentMemoryFigures & {
      readonly unit: string;
      /** What launched it, such as `claude` or `codex`. */
      readonly agent: string;
      /** Undefined for a process several threads share. */
      readonly threadId: string | undefined;
    }
  >;
  /** Windows only: names of programs that agents started and that no limit holds. */
  readonly notHeld?: ReadonlyArray<string> | undefined;
}

/** On systems that can hold agents to a memory limit. */
export interface AgentMemoryControl {
  /**
   * Makes these limits count, also for agents that run. Until the first call the defaults do, but
   * nothing that already has a limit gets another one.
   * Succeeds with false when the system refused some of it; `use` then tells what counts.
   */
  readonly applyLimits: (setting: AgentMemorySetting) => Effect.Effect<boolean>;
  /** Read afresh at each call. Undefined where this computer turned out not to support limits. */
  readonly use: Effect.Effect<AgentMemoryUse | undefined>;
}

export interface AgentScopeShape {
  /** On macOS the native monitor can only identify an agent tree by its live root PID. */
  readonly processes?: {
    readonly roots: ReadonlyMap<number, AgentProcess>;
    readonly register: (pid: number, agent: string, threadId?: string) => () => void;
  };
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    /** Terminals may survive restarts; agents must remain eligible for orphan cleanup. */
    readonly survivesRestart?: boolean | undefined;
    /** Serves several threads, so none of them can force-stop it or be charged its memory. */
    readonly shared?: boolean | undefined;
    /** What `AgentMemoryKill.serves` is to say. Asked when it happens, as sessions come and go. */
    readonly serves?: (() => ReadonlyArray<string>) | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  /**
   * Whether the thread's own agent was killed for memory; a command it outlived does not count.
   * With a provider session, also whether the process that session shared with others was.
   */
  readonly oomKilled: (threadId: string, providerSessionId?: string) => Effect.Effect<boolean>;
  readonly memoryKills?: Stream.Stream<AgentMemoryKill>;
  readonly memory?: AgentMemoryControl;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. `sigkill` says the agent died of a SIGKILL
   * T3 did not send, which `oomKilled` reports if the kernel counted an OOM kill.
   */
  readonly stop: (
    unit: string,
    options?: {
      readonly sigkill?: boolean | undefined;
      /** Grace for descendants to exit by themselves; the OOM check does not wait for it. */
      readonly stopDelay?: Duration.Input | undefined;
    },
  ) => Effect.Effect<void>;
  /**
   * Windows has no scope to launch into: once the agent is running, this puts it in a job
   * object that `stop` ends, so background work whose shell has exited ends with it.
   * On Linux the scope already holds the agent, and its PID tells its own OOM kill from a tool's.
   */
  readonly hold: (unit: string, pid: number) => Effect.Effect<void>;
  /** Windows only: the processes in the unit's job, including workers whose shell has exited. */
  readonly windowsJobPids?: (unit: string) => ReadonlyArray<number>;
  /** Windows only: what agents started, without the agents themselves. */
  readonly windowsPrograms?: () => ReadonlyArray<AgentProgram>;
  /**
   * SIGKILLs every process in the thread's own scope, which works even while
   * the kernel throttles them. Shared scopes serve other threads and are never
   * killed here. Succeeds with whether a scope was killed.
   */
  readonly kill: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Where agents' memory can be read: the cgroup of this server's agents slice and of each
   * live agent scope, with the thread that owns it. Undefined without scopes.
   */
  readonly controlGroups: Effect.Effect<AgentControlGroups | undefined>;
  /**
   * Forgets the thread's scope. The session manager calls it before it opens
   * a provider session, so a scope only answers for the session that launched
   * it, even when the next session runs without one (Cursor, OpenCode).
   */
  readonly clear: (threadId: string) => Effect.Effect<void>;
}

export function trackAgentProcess(
  { processes }: AgentScopeShape,
  scope: Scope.Scope,
  pid: number,
  agent: string,
  threadId?: string,
) {
  if (!processes) return Effect.void;
  return Effect.uninterruptible(
    Effect.sync(() => processes.register(pid, agent, threadId)).pipe(
      Effect.flatMap((unregister) => Scope.addFinalizer(scope, Effect.sync(unregister))),
    ),
  );
}

// Effect reports a signal exit only as this message.
const SIGNAL_EXIT = /receipt of signal: '(SIG[A-Z0-9]+)'/;

/** Signal name from an Effect ChildProcess `exitCode` failure, if reported. */
export function exitSignalFromCause(error: unknown): NodeJS.Signals | undefined {
  const inner =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : error;
  if (!(inner instanceof Error)) return undefined;
  return SIGNAL_EXIT.exec(inner.message)?.[1] as NodeJS.Signals | undefined;
}

/**
 * Stops an agent's scope once, whether its exit or its session's close comes first.
 * Call `beginTeardown` before T3 kills the agent, so that SIGKILL is not taken for an OOM kill.
 */
export function createScopeStopper(agentScope: AgentScopeShape, unit: string | undefined) {
  let stopped: Deferred.Deferred<void> | undefined;
  let tearingDown = false;
  return {
    beginTeardown: () => {
      tearingDown = true;
    },
    stop: (sigkill = false, stopDelay?: Duration.Input) => {
      if (unit === undefined) return Effect.void;
      // Read now: a teardown that begins after the exit did not cause it.
      const unexpectedSigkill = sigkill && !tearingDown;
      return Effect.suspend(() => {
        if (stopped !== undefined) return Deferred.await(stopped);
        const done = Deferred.makeUnsafe<void>();
        stopped = done;
        return agentScope
          .stop(unit, { sigkill: unexpectedSigkill, stopDelay })
          .pipe(Effect.onExit((exit) => Deferred.done(done, exit)));
      }).pipe(Effect.uninterruptible);
    },
  };
}

export interface AgentControlGroups {
  /** Relative to the cgroup root, such as `/user.slice/.../app-t3code-agents_0123456789ab.slice`. */
  readonly slice: string;
  readonly scopes: ReadonlyArray<{
    readonly path: string;
    /** Undefined for a process several threads share. */
    readonly threadId: string | undefined;
    /** What launched it, such as `claude` or `codex`. */
    readonly agent: string;
  }>;
}

export interface AgentScopeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The systemd scope the command runs in, or the Windows job it is held in, for `stop`. */
  readonly unit?: string | undefined;
  /** The POSIX shell that runs the launch script; hosts without /bin/sh resolve another. */
  readonly shell?: string | undefined;
  /**
   * What this one start needs beside its environment: on Windows to join its job at once, on macOS
   * the mark by which `stop` finds what the agent left running. Every start takes it from its own
   * launch, never from an environment that others use too.
   */
  readonly env?: Readonly<Record<string, string>> | undefined;
}

/** The environment options of a start, with what its launch needs. */
export function launchEnvironment(
  launch: Pick<AgentScopeCommand, "env">,
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly extendEnv?: boolean | undefined;
  },
) {
  const { env, extendEnv } = options;
  if (launch.env === undefined) {
    return {
      ...(env === undefined ? {} : { env }),
      ...(extendEnv === undefined ? {} : { extendEnv }),
    };
  }
  return { env: { ...env, ...launch.env }, extendEnv: extendEnv ?? env === undefined };
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    oomKilled: () => Effect.succeed(false),
    stop: () => Effect.void,
    hold: () => Effect.void,
    kill: () => Effect.succeed(false),
    controlGroups: Effect.undefined,
    clear: () => Effect.void,
  }),
});

export const AgentScopeThreadId = Context.Reference<string | undefined>(
  "@t3tools/shared/AgentScope/ThreadId",
  { defaultValue: () => undefined },
);

// Above the user manager's default (200) so agents die before the session, but close
// to it: jobs agents detach with `systemd-run --user` get that default, so a detached
// job using most of memory dies before an agent does.
export const AGENT_OOM_SCORE_ADJ = 300;

export const RAISE_OOM_SCORE_LINE = `{ echo ${AGENT_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null`;

const LAUNCH_SCRIPT = [RAISE_OOM_SCORE_LINE, 'exec "$@"'].join("\n");

// systemd-run needs XDG_RUNTIME_DIR to reach this user's manager.
const SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "shift",
  'exec "$@"',
].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
}

const DEFAULT_SHELL = "/bin/sh";

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** An executable file for launchers that take a path, not a command line, such as Playwright. */
export function agentScopeLauncherScript(launch: AgentScopeCommand): string {
  const command = [launch.command, ...launch.args].map(quoteShell).join(" ");
  const shell = launch.shell ?? DEFAULT_SHELL;
  const interpreter = shell.startsWith("/") && !/[\s\0]/.test(shell) ? shell : DEFAULT_SHELL;
  return `#!${interpreter}\nexec ${command} "$@"\n`;
}

/** Exec at every step preserves the agent PID, stdio, and signals; systemd-run places it and descendants in the scope. */
export function agentScopeCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly scope?: AgentSystemdScope | undefined;
  readonly shell?: string | undefined;
}): AgentScopeCommand {
  const { command, args, scope, shell = DEFAULT_SHELL } = input;
  if (scope === undefined) {
    return { command: shell, args: ["-c", LAUNCH_SCRIPT, "t3-agent", command, ...args], shell };
  }
  return {
    command: shell,
    args: [
      "-c",
      SCOPED_LAUNCH_SCRIPT,
      "t3-agent",
      scope.runtimeDir,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      // systemd < 250 forks pkttyagent when stdin is a tty, and it stays as the command's child.
      "--no-ask-password",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      command,
      ...args,
    ],
    shell,
  };
}
