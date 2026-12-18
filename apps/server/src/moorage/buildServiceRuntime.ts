// oxlint-disable effecttsgo/node-builtin-import -- runs inside the service launcher, which uses Node built-ins without Effect
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";

const INSTALL_SENTINEL = ".install-complete";
const LIB_FILES = ["libatomic.so.1", "libatomic.so.1.LICENSE"] as const;
const OLD_BINARY_PREFIX = ".old-";

let oldBinarySequence = 0;

export const buildServiceRuntimeDir = (baseDir: string): string =>
  NodePath.join(baseDir, "runtime", "builds");

export const buildServiceBinDir = (baseDir: string): string =>
  NodePath.join(buildServiceRuntimeDir(baseDir), "bin");

const normalizeWindowsPathEntry = (entry: string): string => {
  let normalized = entry.trim().replaceAll("/", "\\").toLowerCase();
  while (
    normalized.length > 1 &&
    normalized.endsWith("\\") &&
    !(normalized.length === 3 && normalized[1] === ":")
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
};

const readEnvPathWindows = (env: NodeJS.ProcessEnv): string => {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      return env[key] ?? "";
    }
  }
  return "";
};

const writeEnvPathWindows = (env: NodeJS.ProcessEnv, value: string): void => {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      delete env[key];
    }
  }
  env.PATH = value;
};

/**
 * Prepends `<baseDir>/runtime/builds/bin` to `env.PATH` on Linux and Windows when that directory
 * exists, moving it ahead of real toolchains even if a login shell or registry PATH put them first.
 */
export async function prependBuildServiceBinToPath(
  env: NodeJS.ProcessEnv,
  baseDir: string,
  options?: { readonly platform?: NodeJS.Platform },
): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- shared with standalone launcher/startup paths
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "win32") return false;
  const binDir = buildServiceBinDir(baseDir);
  const isDirectory = await NodeFSP.stat(binDir).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
  if (!isDirectory) return false;

  if (platform === "win32") {
    const current = readEnvPathWindows(env);
    const binKey = normalizeWindowsPathEntry(binDir);
    const existing = current
      .split(";")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && normalizeWindowsPathEntry(entry) !== binKey);
    const nextPath = [binDir, ...existing].join(";");
    if (current === nextPath) return false;
    writeEnvPathWindows(env, nextPath);
    return true;
  }

  const existing = (env.PATH ?? "")
    .split(":")
    .filter((entry) => entry.length > 0 && entry !== binDir);
  const nextPath = [binDir, ...existing].join(":");
  if (env.PATH === nextPath) return false;
  env.PATH = nextPath;
  return true;
}

const exists = (target: string) =>
  NodeFSP.access(target).then(
    () => true,
    () => false,
  );

const copyExecutable = async (source: string, destination: string) => {
  await NodeFSP.copyFile(source, destination);
  await NodeFSP.chmod(destination, 0o755);
};

const sweepOldBinaries = async (dir: string) => {
  const entries = await NodeFSP.readdir(dir).catch(() => []);
  for (const entry of entries) {
    if (!entry.startsWith(OLD_BINARY_PREFIX)) continue;
    await NodeFSP.rm(NodePath.join(dir, entry), { force: true }).catch(() => undefined);
  }
};

/**
 * Replaces a file on Windows by renaming any existing file out of the way first so a running
 * executable can stay mapped while the new binary takes its path with a fresh file identity.
 */
const replaceFileWindows = async (stagedPath: string, destinationPath: string) => {
  const dir = NodePath.dirname(destinationPath);
  const base = NodePath.basename(destinationPath);
  await NodeFSP.mkdir(dir, { recursive: true });
  if (!(await exists(destinationPath))) {
    await NodeFSP.rename(stagedPath, destinationPath);
    return;
  }
  oldBinarySequence += 1;
  const nonce = NodeCrypto.randomBytes(4).toString("hex");
  const oldPath = NodePath.join(
    dir,
    `${OLD_BINARY_PREFIX}${base}.${process.pid}.${nonce}.${oldBinarySequence}`,
  );
  await NodeFSP.rename(destinationPath, oldPath);
  try {
    await NodeFSP.rename(stagedPath, destinationPath);
  } catch (error) {
    await NodeFSP.rename(oldPath, destinationPath).catch(() => undefined);
    throw error;
  }
  await NodeFSP.rm(oldPath, { force: true }).catch(() => undefined);
};

/**
 * Refreshes the stable build-service runtime copy (`<baseDir>/runtime/builds`) from a committed
 * release without stopping or restarting the running build service. On Linux every file is swapped
 * by atomic rename; on Windows running executables are renamed aside before the new copies move in
 * so `SelfRestart` detects the new file identity once idle.
 */
export async function refreshBuildServiceRuntime(
  baseDir: string,
  version: string,
  options?: { readonly platform?: NodeJS.Platform },
): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "win32") return false;
  if (!isExactServiceVersion(version)) return false;

  const buildsDir = buildServiceRuntimeDir(baseDir);
  const buildsBin = buildServiceBinDir(baseDir);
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
  const entries = await NodeFSP.readdir(buildsDir).catch(() => []);
  for (const entry of entries) {
    if (!entry.startsWith(".staging-")) continue;
    await NodeFSP.rm(NodePath.join(buildsDir, entry), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }

  if (platform === "win32") {
    const sourceT3 = NodePath.join(versionDir, "t3.exe");
    const sourceShim = NodePath.join(versionDir, "build-shim", "t3-build-shim.exe");
    if (!(await exists(sourceT3)) || !(await exists(sourceShim))) return false;

    await sweepOldBinaries(buildsDir);
    await sweepOldBinaries(buildsBin);

    const staging = await NodeFSP.mkdtemp(NodePath.join(buildsDir, ".staging-"));
    try {
      const stagedT3 = NodePath.join(staging, "t3.exe");
      const stagedShim = NodePath.join(staging, "t3-build-shim.exe");
      const stagedCargo = NodePath.join(staging, "cargo.exe");
      const stagedDotnet = NodePath.join(staging, "dotnet.exe");
      const stagedSentinel = NodePath.join(staging, INSTALL_SENTINEL);

      await NodeFSP.copyFile(sourceT3, stagedT3);
      await NodeFSP.copyFile(sourceShim, stagedShim);
      await NodeFSP.copyFile(sourceShim, stagedCargo);
      await NodeFSP.copyFile(sourceShim, stagedDotnet);
      await NodeFSP.writeFile(stagedSentinel, `${version}\n`);

      await replaceFileWindows(stagedT3, NodePath.join(buildsDir, "t3.exe"));
      await replaceFileWindows(stagedShim, NodePath.join(buildsDir, "t3-build-shim.exe"));
      await replaceFileWindows(stagedCargo, NodePath.join(buildsBin, "cargo.exe"));
      await replaceFileWindows(stagedDotnet, NodePath.join(buildsBin, "dotnet.exe"));
      await replaceFileWindows(stagedSentinel, sentinelPath);
      return true;
    } finally {
      await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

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
