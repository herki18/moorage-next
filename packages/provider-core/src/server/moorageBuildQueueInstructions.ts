// Moorage Next: the queue explains itself with `t3-build-service guide`, so agents only learn that
// it is there. The text can then follow the installed queue without a new server.

let installed = false;

/** Called once at startup, before any agent starts. */
export const setBuildQueueInstalled = (value: boolean): void => {
  installed = value;
};

/** Empty where no queue is installed: an agent would look for a command that isn't there. */
export const buildQueueInstructions = (): string =>
  installed
    ? " Heavy commands take turns in this computer's build queue. Before your first build, type check, large test run or other heavy command, read `t3-build-service guide`."
    : "";
