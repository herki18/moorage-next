// Moorage Next: `turn` explains itself with `turn help`, and the older queue with
// `t3-build-service guide`, so agents only learn that they are there. How a project is built stays
// in the project.

let hasTurn = false;
let hasBuildQueue = false;

/** Both are called once at startup, before any agent starts. */
export const setTurnInstalled = (value: boolean): void => {
  hasTurn = value;
};
export const setBuildQueueInstalled = (value: boolean): void => {
  hasBuildQueue = value;
};

const TURN =
  "Heavy commands take turns on this computer. Put `turn KIND --memory GB --` in front of every build, type check, test run or other command that keeps the processor busy for more than about half a minute, even with little memory, or that uses more than 2 GB. Ask for the least memory it needs: it may use no more. Leave `turn` out for quick commands and for project scripts that call it themselves. Don't start heavy commands with `systemd-run` or `nice` instead: they go around the line. Before the first one, read `turn help`.";
const BUILD_QUEUE =
  "Heavy commands take turns in this computer's build queue. Before your first build, type check, large test run or other heavy command, run `t3-build-service guide` and follow it.";

/** For a provider's own subagents, which don't see the runtime info. */
export const buildQueueSubagentInstructions = (): string => {
  if (hasTurn) return TURN;
  return hasBuildQueue ? BUILD_QUEUE : "";
};

/** Empty where neither is installed: an agent would look for a command that isn't there. */
export const buildQueueInstructions = (): string => {
  const text = buildQueueSubagentInstructions();
  return text && ` ${text} Tell subagents you start to do the same.`;
};
