// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node tooling looks at PATH before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export function vitePlusCommand(
  args: ReadonlyArray<string>,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass the platform explicitly.
  platform: NodeJS.Platform = process.platform,
): [command: string, args: Array<string>] {
  // Windows cannot spawn the package manager's vp.cmd shim without a shell.
  // Use Vite+'s exported JS entry with this Node instead, keeping paths and
  // arguments literal. Resolve here, not from the patch check's temporary cwd.
  if (platform === "win32") {
    return [
      process.execPath,
      [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), ...args],
    ];
  }
  return ["vp", [...args]];
}

// The whole workspace was measured at 7 to 11 GB. Reserving less lets two checks start together and
// run the computer out of memory. A few files use far less, more when many others import them.
const TYPE_CHECKS = {
  everything: { gigabytes: 12, name: "Moorage Next check" },
  "some files": { gigabytes: 4, name: "Moorage Next check of some files" },
};

/**
 * The same command, taking its turn in this computer's build queue. Undefined where there is no
 * queue (CI, Windows, most computers), an older one without `run`, or the queue started us already.
 */
export function queuedTypeCheck(
  [command, args]: readonly [command: string, args: ReadonlyArray<string>],
  scope: keyof typeof TYPE_CHECKS,
  env: NodeJS.ProcessEnv = process.env,
): [command: string, args: Array<string>] | undefined {
  if (env.CI || env.MOORAGE_BUILD_INSIDE) return undefined;
  for (const dir of (env.PATH ?? "").split(NodePath.delimiter)) {
    const cli = NodePath.join(dir, "t3-build-service");
    try {
      // An older one is a script that doesn't know `run`.
      if (!dir || NodePath.basename(NodeFS.realpathSync(cli)) !== "t3-build-shim") continue;
    } catch {
      continue;
    }
    const { gigabytes, name } = TYPE_CHECKS[scope];
    const options = ["--memory", String(gigabytes), "--name", name];
    return [cli, ["run", ...options, "--", command, ...args]];
  }
  return undefined;
}
