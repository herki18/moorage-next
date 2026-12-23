// oxlint-disable effecttsgo/node-builtin-import -- Standalone launcher that is replaced by, or waits for, one process.
// `vp run check [paths]`: format, lint, type errors and the Effect rules. Waits for
// its turn where `turn` is installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { typeCheckInTurn } from "./check-changed-command.ts";

const effectTsgo = NodeURL.fileURLToPath(
  new URL("dist/effect-tsgo.cjs", import.meta.resolve("@effect/tsgo/package.json")),
);
const args = process.argv.slice(2);
const [command, commandArgs] = typeCheckInTurn(
  [process.execPath, [effectTsgo, "vp", "check", ...args]],
  args.some((arg) => !arg.startsWith("-")) ? "some files" : "everything",
).command;

const child = NodeChildProcess.spawn(command, commandArgs, { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
});
