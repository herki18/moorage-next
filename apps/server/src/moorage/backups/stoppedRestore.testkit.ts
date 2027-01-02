// oxlint-disable effecttsgo/node-builtin-import -- a program that ends like a computer that loses its power.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeWorkerThreads from "node:worker_threads";

/** Replaces the lists in `BASE` with `SET` and is killed at `STOP`, with them in use or not. */
const { STOP = "", OPEN, BASE = "", SET = "" } = process.env;
const AFTER = ["decided", "first", "second", "third"];

const end = () => process.kill(process.pid, "SIGKILL");
let decided = false;
/** How many of the three are in place. */
let placed = 0;
const reached = () => {
  if (decided && AFTER[placed] === STOP) end();
};

// The file that decides a restore, and a database that comes into its place, arrive by a rename.
const rename = NodeFS.rename;
Object.defineProperty(NodeModule.createRequire(import.meta.url)("node:fs"), "rename", {
  value: (from: string, to: string, done: (error: Error | null) => void) => {
    const decides = to.endsWith("ready.json");
    if (decides && STOP === "before") end();
    rename(from, to, (error) => {
      if (decides) decided = true;
      else if (decided && from.includes("restoring")) placed += 1;
      reached();
      done(error);
    });
  },
});

NodeModule.syncBuiltinESMExports();

// With the lists in use each is in place with its commit, which a worker makes and answers.
const post = NodeWorkerThreads.Worker.prototype.postMessage;
NodeWorkerThreads.Worker.prototype.postMessage = function (message, ...more) {
  if (decided && JSON.stringify(message).includes('"COMMIT"'))
    this.once("message", () => {
      placed += 1;
      reached();
    });
  return post.call(this, message, ...more);
};

// Only now, or they would hold the functions from before.
const Effect = await import("effect/Effect");
const { setsOn, startLists } = await import("./backups.testkit.ts");

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      if (OPEN === "true") yield* startLists(BASE);
      yield* (yield* setsOn(BASE)).restore(SET, { replace: true });
    }),
  ),
);
