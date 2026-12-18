// oxlint-disable effecttsgo/node-builtin-import -- runs inside the service launcher, which uses Node built-ins without Effect
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";

const INSTALL_SENTINEL = ".install-complete";
const LIB_FILES = ["libatomic.so.1", "libatomic.so.1.LICENSE"] as const;

export const buildServiceRuntimeDir = (baseDir: string): string =>
  NodePath.join(baseDir, "runtime", "builds");

const exists = (target: string) =>
  NodeFSP.access(target).then(
    () => true,
    () => false,
  );

const copyExecutable = async (source: string, destination: string) => {
  await NodeFSP.copyFile(source, destination);
  await NodeFSP.chmod(destination, 0o755);
};

/**
 * Refreshes the stable Linux build-service runtime copy (`<baseDir>/runtime/builds`) from a
 * committed release without stopping or restarting `moorage-next-builds.service`. Every file is
 * swapped by rename so a running build service or shim keeps its open inodes intact and picks up
 * the new binary on its next start.
 */
export async function refreshBuildServiceRuntime(
  baseDir: string,
  version: string,
  options?: { readonly platform?: NodeJS.Platform },
): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  if ((options?.platform ?? process.platform) !== "linux") return false;
  if (!isExactServiceVersion(version)) return false;

  const buildsDir = buildServiceRuntimeDir(baseDir);
  const sentinelPath = NodePath.join(buildsDir, INSTALL_SENTINEL);
  const current = await NodeFSP.readFile(sentinelPath, "utf8").then(
    (text) => text.trim(),
    () => undefined,
  );
  // Only refresh an existing builds setup; never install one on machines that opted out.
  if (current === undefined) return false;
  if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) >= 0) {
    return false;
  }

  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  const sourceT3 = NodePath.join(versionDir, "t3");
  const sourceShim = NodePath.join(versionDir, "build-shim", "t3-build-shim");
  if (!(await exists(sourceT3)) || !(await exists(sourceShim))) return false;

  const staging = await NodeFSP.mkdtemp(NodePath.join(buildsDir, ".staging-"));
  try {
    const stagedT3 = NodePath.join(staging, "t3");
    const stagedShim = NodePath.join(staging, "t3-build-shim");
    const stagedSentinel = NodePath.join(staging, INSTALL_SENTINEL);

    await copyExecutable(sourceT3, stagedT3);
    await copyExecutable(sourceShim, stagedShim);

    const stagedLibs: Array<readonly [string, string]> = [];
    for (const libName of LIB_FILES) {
      const sourceLib = NodePath.join(versionDir, "lib", libName);
      if (!(await exists(sourceLib))) continue;
      const stagedLib = NodePath.join(staging, libName);
      await NodeFSP.copyFile(sourceLib, stagedLib);
      stagedLibs.push([stagedLib, NodePath.join(buildsDir, "lib", libName)]);
    }

    await NodeFSP.writeFile(stagedSentinel, `${version}\n`);

    if (stagedLibs.length > 0) {
      await NodeFSP.mkdir(NodePath.join(buildsDir, "lib"), { recursive: true });
      for (const [from, to] of stagedLibs) {
        await NodeFSP.rename(from, to);
      }
    }
    await NodeFSP.rename(stagedT3, NodePath.join(buildsDir, "t3"));
    await NodeFSP.rename(stagedShim, NodePath.join(buildsDir, "t3-build-shim"));
    await NodeFSP.rename(stagedSentinel, sentinelPath);
    return true;
  } finally {
    await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}
