// oxlint-disable effecttsgo/node-builtin-import -- Standalone launcher that is replaced by, or waits for, one process.
// `vp run check [paths]`: format, lint, type errors and the Effect rules. Takes its turn in the
// build queue where one is installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { queuedTypeCheck } from "./check-changed-command.ts";

const args = ["vp", "check", ...process.argv.slice(2)];
const hasPaths = args.slice(2).some((arg) => !arg.startsWith("-"));
const direct = [
  process.execPath,
  [
    NodeURL.fileURLToPath(
      new URL("dist/effect-tsgo.cjs", import.meta.resolve("@effect/tsgo/package.json")),
    ),
    ...args,
  ],
] as const;
const [command, commandArgs] =
  queuedTypeCheck(["effect-tsgo", args], hasPaths ? "some files" : "everything")?.command ?? direct;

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
