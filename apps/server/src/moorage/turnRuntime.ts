// oxlint-disable effecttsgo/node-builtin-import -- plain file placement, beside buildServiceRuntime.ts.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** Its own folder: the older build queue's goes away with that queue. */
export const turnBinDir = (baseDir: string): string =>
  NodePath.join(baseDir, "runtime", "turn", "bin");

const read = (file: string) => NodeFSP.readFile(file).catch(() => undefined);

/**
 * Puts the `turn` that came with this release where updates and pruning leave it alone, and that
 * folder on the PATH agents inherit. The server does this at its own start, because the launcher
 * that installs an update may be too old to know `turn`. Succeeds with whether `turn` is there.
 */
export async function placeTurn(
  env: NodeJS.ProcessEnv,
  baseDir: string,
  releaseDir: string,
): Promise<boolean> {
  const binDir = turnBinDir(baseDir);
  const target = NodePath.join(binDir, "turn");
  const [released, placed] = await Promise.all([
    read(NodePath.join(releaseDir, "turn")),
    read(target),
  ]);
  if (released !== undefined && (placed === undefined || !released.equals(placed))) {
    await NodeFSP.mkdir(binDir, { recursive: true });
    // Renamed, so commands that wait or run keep the program they started with.
    const staged = `${target}.${process.pid}`;
    await NodeFSP.writeFile(staged, released, { mode: 0o755 });
    await NodeFSP.rename(staged, target);
  } else if (placed === undefined) {
    return false;
  }
  const others = (env.PATH ?? "").split(NodePath.delimiter).filter((dir) => dir !== binDir);
  env.PATH = [binDir, ...others].join(NodePath.delimiter);
  return true;
}
