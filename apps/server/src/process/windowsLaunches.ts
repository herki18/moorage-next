/**
 * Agents about to be started on Windows. A program must be in its jobs before it starts another:
 * Node then enters a job of its own, which keeps it out of the shared one. The server can hear of a
 * new process too late for that, so the thread that starts it puts it there.
 */
export interface WindowsLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Handles of the jobs to join, outermost first. */
  readonly jobs: () => ReadonlyArray<bigint>;
  /** No process was started. */
  readonly failed: () => void;
}

const LAUNCH_WAIT_MS = 10_000;
// Names that say nothing about which program a runtime runs.
const RUNTIMES = new Set(["node", "t3", "electron", "cmd"]);

let expected: ReadonlyArray<{ readonly launch: WindowsLaunch; readonly until: number }> = [];

const programOf = (text: string) =>
  text
    .replace(/[\^"]/g, "")
    .replace(/^.*[\\/]/s, "")
    .replace(/\.(?:exe|cmd|bat|com|[cm]?js)$/i, "")
    .toLowerCase();

export const expectWindowsLaunch = (launch: WindowsLaunch, now: number) => {
  expected = [
    ...expected.filter(({ until }) => until > now),
    { launch, until: now + LAUNCH_WAIT_MS },
  ];
};

/** Providers resolve the command further, to an npm package's script or a line for cmd.exe. */
export const takeWindowsLaunch = (
  command: string,
  args: ReadonlyArray<string>,
  now: number,
): WindowsLaunch | undefined => {
  const isExact = ({ launch }: (typeof expected)[number]) =>
    launch.command === command &&
    launch.args.length === args.length &&
    launch.args.every((arg, index) => arg === args[index]);
  const programs = new Set([command, ...args].map(programOf));
  const live = expected.filter(({ until }) => until > now);
  const found =
    live.find(isExact) ??
    live.find(({ launch }) => {
      const program = programOf(launch.command);
      return !RUNTIMES.has(program) && programs.has(program);
    });
  expected = live.filter((one) => one !== found);
  return found?.launch;
};
