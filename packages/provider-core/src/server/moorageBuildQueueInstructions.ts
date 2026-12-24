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
  "Heavy commands take turns on this computer. Use the project's own scripts for builds, type checks and large test runs: they wait for their turn by themselves. Put `turn KIND --memory GB --` only in front of a command that uses more than 2 GB of memory, with the least it needs, and not in front of small test runs or scripts that do so themselves. Before the first one, read `turn help`.";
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
