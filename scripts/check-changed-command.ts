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

function isProgram(file: string): boolean {
  try {
    NodeFS.accessSync(file, NodeFS.constants.X_OK);
    return NodeFS.statSync(file).isFile();
  } catch {
    return false;
  }
}

// The whole workspace was measured at 7 to 13 GB, more the quieter the computer. A few files use far less, more when many others
// import them.
const TYPE_CHECK_GIGABYTES = { everything: 18, "some files": 6 };

/**
 * The same command, waiting until this computer has room for another type check. Unchanged where
 * `turn` (native/turn) isn't installed, as in CI and on most computers.
 */
export function typeCheckInTurn(
  [name, args]: readonly [command: string, args: ReadonlyArray<string>],
  scope: keyof typeof TYPE_CHECK_GIGABYTES,
  env: NodeJS.ProcessEnv = process.env,
): { readonly command: [string, Array<string>]; readonly takesTurn: boolean } {
  const turn = (env.PATH ?? "")
    .split(NodePath.delimiter)
    .filter((dir) => dir !== "")
    .flatMap((dir) => ["turn", "turn.exe"].map((name) => NodePath.join(dir, name)))
    .find((file) => isProgram(file));
  return turn === undefined
    ? { command: [name, [...args]], takesTurn: false }
    : {
        command: [
          turn,
          ["typecheck", "--memory", String(TYPE_CHECK_GIGABYTES[scope]), "--", name, ...args],
        ],
        takesTurn: true,
      };
}
