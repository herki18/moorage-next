// oxlint-disable effecttsgo/node-builtin-import -- plain file placement, beside buildServiceRuntime.ts.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { setWindowsPath } from "@t3tools/shared/shell";

import { buildServiceBinDir } from "./buildServiceRuntime.ts";

/** Its own folder: the older build queue's goes away with that queue. */
export const turnBinDir = (baseDir: string): string =>
  NodePath.join(baseDir, "runtime", "turn", "bin");

const read = (file: string) => NodeFSP.readFile(file).catch(() => undefined);

const REPLACED = "old-";

/**
 * Windows puts no file in the place of a program that runs, but lets that one be moved. It can only
 * be removed once nothing runs from it, so each start clears away what it can. It keeps its name in
 * a folder of its own: Windows calls a program by what its file is called now, and a command whose
 * `turn` has another name counts as gone.
 */
async function replaceRunning(staged: string, target: string): Promise<void> {
  const folder = NodePath.join(NodePath.dirname(target), `${REPLACED}${NodeCrypto.randomUUID()}`);
  const old = NodePath.join(folder, NodePath.basename(target));
  await NodeFSP.mkdir(folder);
  const wasThere = await NodeFSP.rename(target, old).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  try {
    await NodeFSP.rename(staged, target);
  } catch (error) {
    if (wasThere) await NodeFSP.rename(old, target);
    throw error;
  }
}

async function clearReplaced(binDir: string): Promise<void> {
  const names = await NodeFSP.readdir(binDir).catch(() => []);
  await Promise.all(
    names
      .filter((name) => name.startsWith(REPLACED))
      .map((name) =>
        NodeFSP.rm(NodePath.join(binDir, name), { recursive: true }).catch(() => undefined),
      ),
  );
}

/**
 * Puts the `turn` that came with this release where updates and pruning leave it alone, and that
 * folder on the PATH agents inherit. The server does this at its own start, because the launcher
 * that installs an update may be too old to know `turn`. Succeeds with whether `turn` is there.
 */
export async function placeTurn(
  env: NodeJS.ProcessEnv,
  baseDir: string,
  releaseDir: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const isWindows = platform === "win32";
  const program = isWindows ? "turn.exe" : "turn";
  const binDir = turnBinDir(baseDir);
  const target = NodePath.join(binDir, program);
  const [released, placed] = await Promise.all([
    read(NodePath.join(releaseDir, program)),
    read(target),
  ]);
  if (released !== undefined && (placed === undefined || !released.equals(placed))) {
    await NodeFSP.mkdir(binDir, { recursive: true });
    // Renamed, so commands that wait or run keep the program they started with.
    const staged = `${target}.${process.pid}`;
    await NodeFSP.writeFile(staged, released, { mode: 0o755 });
    // An older one that can't be replaced now is better than none.
    await (isWindows ? replaceRunning(staged, target) : NodeFSP.rename(staged, target)).catch(
      async (error: unknown) => {
        await NodeFSP.rm(staged, { force: true }).catch(() => undefined);
        if (placed === undefined) throw error;
      },
    );
  } else if (placed === undefined) {
    return false;
  }
  if (isWindows) {
    await clearReplaced(binDir);
  } else {
    // Login shells, which Codex uses, build their PATH anew from the shell files. Those name the
    // folder of the older build queue.
    const link = NodePath.join(buildServiceBinDir(baseDir), program);
    if ((await NodeFSP.readlink(link).catch(() => undefined)) !== target) {
      const staged = `${link}.${process.pid}`;
      await NodeFSP.symlink(target, staged)
        .then(() => NodeFSP.rename(staged, link))
        .catch(() => undefined);
    }
  }
  const others = (env.PATH ?? env.Path ?? "")
    .split(NodePath.delimiter)
    .filter((dir) => dir !== binDir);
  const path = [binDir, ...others].join(NodePath.delimiter);
  if (isWindows) {
    setWindowsPath(env, path);
    // Set by Git Bash, when the server was started from it. A login shell of an agent would take
    // this one for the PATH, and not find `turn`.
    delete env.ORIGINAL_PATH;
  } else {
    env.PATH = path;
  }
  return true;
}
