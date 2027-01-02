// `turn` explains itself with `turn help`, and the older queue with `t3-build-service guide`, so
// agents only learn that they are there. How a project is built stays in the project.

let hasTurn = false;
let isWindows = false;
let hasBuildQueue = false;

/** Both are called once at startup, before any agent starts. */
export const setTurnInstalled = (value: boolean, platform: NodeJS.Platform = "linux"): void => {
  hasTurn = value;
  isWindows = platform === "win32";
};
export const setBuildQueueInstalled = (value: boolean): void => {
  hasBuildQueue = value;
};

const turn = ({ memory, around }: { readonly memory: string; readonly around: string }) =>
  `Heavy commands take turns on this computer. Put \`turn KIND --memory GB --\` in front of every build, type check, test run or other command that keeps the processor busy for more than about half a minute, even with little memory, or that uses more than 2 GB. ${memory} Leave \`turn\` out for quick commands and for project scripts that call it themselves. ${around} Before the first one, read \`turn help\`.`;
const ON_LINUX = {
  memory: "Ask for the least memory it needs: it may use no more.",
  around:
    "Don't start heavy commands with `systemd-run` or `nice` instead: they go around the line.",
};
const ON_WINDOWS = {
  // What programs reserve counts there, which was measured at up to 41 % more than they use.
  memory: "Ask for half as much memory again as it needs: it may use no more.",
  // Before Windows had this line, agents of one project there wrote 37 lock scripts of their own.
  around:
    "Don't start heavy commands with `Start-Process` instead: they go around the line. Make no locks or queues of your own: this line is for all projects on the computer.",
};
const BUILD_QUEUE =
  "Heavy commands take turns in this computer's build queue. Before your first build, type check, large test run or other heavy command, run `t3-build-service guide` and follow it.";

/** Empty where neither is installed: an agent would look for a command that isn't there. */
export const heavyCommandsRule = (): string => {
  if (hasTurn) return turn(isWindows ? ON_WINDOWS : ON_LINUX);
  return hasBuildQueue ? BUILD_QUEUE : "";
};
