/**
 * A program must be in its jobs before it starts another: Node then enters a job of its own, which
 * keeps it out of the shared one. The server can hear of a new process too late for that, so the
 * thread that starts it puts it there. This variable names the unit whose jobs it joins, and is
 * taken out again before the program starts.
 */
const UNIT_VARIABLE = "MOORAGE_AGENT_UNIT";

/**
 * As the server's own thread opens it before it hands out any job. `ffi-rs` keeps one list for all
 * threads, so one that opened it again could change that list while another reads it.
 */
export const KERNEL32 = "t3-kernel32";

export interface WindowsLaunch {
  /** Handles of the jobs to join, outermost first. They stay open until it has settled. */
  readonly jobs: ReadonlyArray<bigint>;
  /** Whether a process was started is known now. */
  readonly settled: (isStarted: boolean) => void;
}

const launchByUnit = new Map<string, () => WindowsLaunch>();

export const windowsLaunchEnvironment = (unit: string) => ({ [UNIT_VARIABLE]: unit });

export const offerWindowsLaunch = (unit: string, launch: () => WindowsLaunch) =>
  void launchByUnit.set(unit, launch);

export const withdrawWindowsLaunch = (unit: string) => void launchByUnit.delete(unit);

/** The environment as the program gets it, and the launch it names, if its unit still exists. */
export const takeWindowsLaunch = (env: NodeJS.ProcessEnv) => {
  if (env[UNIT_VARIABLE] === undefined) return { env, launch: undefined };
  const { [UNIT_VARIABLE]: unit = "", ...rest } = env;
  return { env: rest, launch: launchByUnit.get(unit)?.() };
};
