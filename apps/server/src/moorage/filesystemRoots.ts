import type { FilesystemRoot, FilesystemRootsResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildWindowsMounts,
  parseDarwinMounts,
  parseLinuxMounts,
  parseWindowsDrives,
  type DiscoveredMount,
} from "../resourceTelemetry/HostResources.ts";
import { readWindowsFixedDrivesNative } from "../resourceTelemetry/windowsFixedDrives.ts";

const windowsFallbackDrive = (homePath: string): ReadonlyArray<DiscoveredMount> => {
  const match = /^([A-Za-z]):/.exec(homePath.trim());
  return match ? [{ mount: `${match[1]!.toUpperCase()}:\\`, isT3Storage: false }] : [];
};

const discoverWindowsDrives = Effect.fn("Moorage.discoverWindowsDrives")(function* (
  homePath: string,
) {
  const nativeDrives = yield* readWindowsFixedDrivesNative();
  if (nativeDrives !== null) {
    const mounts = buildWindowsMounts(nativeDrives, []);
    if (mounts.length > 0) return mounts;
  }
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isSome(spawner)) {
    const hostEnv = yield* HostProcess.Environment;
    const output = yield* spawner.value
      .string(
        ChildProcess.make(
          windowsPowerShellPath(hostEnv),
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { \"$($_.Name)`t$($_.VolumeLabel)\" }",
          ],
          { stdin: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.orElseSucceed(() => ""),
      );
    const parsed = parseWindowsDrives(output, []);
    if (parsed.length > 0) return parsed;
  }
  return windowsFallbackDrive(homePath);
});

const discoverDarwinVolumes = Effect.fn("Moorage.discoverDarwinVolumes")(function* () {
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isSome(spawner)) {
    const output = yield* spawner.value
      .string(ChildProcess.make("/sbin/mount", [], { stdin: "ignore", stderr: "ignore" }))
      .pipe(
        Effect.timeout("1 second"),
        Effect.orElseSucceed(() => ""),
      );
    const parsed = parseDarwinMounts(output, []);
    if (parsed.length > 0) return parsed;
  }
  return [{ mount: "/", isT3Storage: false }] satisfies ReadonlyArray<DiscoveredMount>;
});

const discoverLinuxMounts = Effect.fn("Moorage.discoverLinuxMounts")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const mountInfo = yield* fs
    .readFileString("/proc/self/mountinfo")
    .pipe(Effect.orElseSucceed(() => ""));
  const parsed = parseLinuxMounts(mountInfo, []);
  return parsed.length > 0
    ? parsed
    : ([{ mount: "/", isT3Storage: false }] satisfies ReadonlyArray<DiscoveredMount>);
});

export const readFilesystemRoots = Effect.fn("Moorage.readFilesystemRoots")(
  function* (): Effect.fn.Return<FilesystemRootsResult, never, FileSystem.FileSystem> {
    const platform = yield* HostProcess.Platform;
    const homePath = yield* HostProcess.HomeDirectory;

    const discovered =
      platform === "win32"
        ? yield* discoverWindowsDrives(homePath)
        : platform === "linux"
          ? yield* discoverLinuxMounts()
          : platform === "darwin"
            ? yield* discoverDarwinVolumes()
            : ([{ mount: "/", isT3Storage: false }] satisfies ReadonlyArray<DiscoveredMount>);

    const kind = platform === "win32" ? "drive" : "mount";
    const roots: Array<FilesystemRoot> = [];
    const seen = new Set<string>();

    if (homePath.trim().length > 0) {
      roots.push({ kind: "home", path: homePath });
      seen.add(homePath);
    }

    const sortedMounts = discovered.toSorted((left, right) =>
      left.mount.localeCompare(right.mount),
    );
    for (const entry of sortedMounts) {
      if (seen.has(entry.mount)) continue;
      seen.add(entry.mount);
      roots.push({
        kind,
        path: entry.mount,
        ...(entry.label ? { label: entry.label } : {}),
      });
    }

    return { homePath, roots };
  },
);
