import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";

import * as WindowsFixedDrives from "../resourceTelemetry/windowsFixedDrives.ts";
import { readFilesystemRoots } from "./filesystemRoots.ts";

const makeFakeFileSystem = (files: Readonly<Record<string, string>>) =>
  FileSystem.layerNoop({
    readFileString: (path) =>
      Object.hasOwn(files, path)
        ? Effect.succeed(files[path]!)
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: path,
            }),
          ),
  });

const makeFakeSpawner = (output: string) =>
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
    string: () => Effect.succeed(output),
  } as unknown as ChildProcessSpawner.ChildProcessSpawner["Service"]);

describe("readFilesystemRoots", () => {
  it.effect("lists home and Linux storage mounts while skipping pseudo filesystems", () =>
    Effect.gen(function* () {
      const mountInfo = [
        "22 1 0:21 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
        "23 1 0:22 / /sys rw,nosuid,nodev,noexec,relatime - sysfs sysfs rw",
        "24 1 0:6 / /dev rw,nosuid,relatime - devtmpfs udev rw",
        "25 1 0:23 / /tmp rw,nosuid,nodev - tmpfs tmpfs rw",
        "26 1 259:2 / / rw,relatime - ext4 /dev/nvme0n1p2 rw",
        "27 26 259:1 / /boot/efi rw,relatime - vfat /dev/nvme0n1p1 rw",
        "28 26 8:16 / /mnt/devdisk rw,relatime - ext4 /dev/sdb1 rw",
        "29 26 7:0 / /snap/core/1 ro,nodev,relatime - squashfs /dev/loop0 ro",
        "30 26 8:32 / /run/media/herki/usb rw,relatime - exfat /dev/sdc1 rw",
      ].join("\n");

      const result = yield* readFilesystemRoots().pipe(
        Effect.provide(makeFakeFileSystem({ "/proc/self/mountinfo": mountInfo })),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.HomeDirectory, "/home/herki"),
      );

      expect(result).toEqual({
        homePath: "/home/herki",
        roots: [
          { kind: "home", path: "/home/herki" },
          { kind: "mount", path: "/" },
          { kind: "mount", path: "/mnt/devdisk" },
          { kind: "mount", path: "/run/media/herki/usb" },
        ],
      });
    }),
  );

  it.effect(
    "lists home and Windows fixed drives via PowerShell fallback when native koffi is absent",
    () =>
      Effect.gen(function* () {
        const result = yield* readFilesystemRoots().pipe(
          Effect.provide(
            Layer.merge(makeFakeFileSystem({}), makeFakeSpawner("C:\\\tSystem\r\nD:\\\tCode\r\n")),
          ),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\herki"),
          Effect.provideService(WindowsFixedDrives.NativeModulePath, null),
        );

        expect(result).toEqual({
          homePath: "C:\\Users\\herki",
          roots: [
            { kind: "home", path: "C:\\Users\\herki" },
            { kind: "drive", path: "C:\\", label: "System" },
            { kind: "drive", path: "D:\\", label: "Code" },
          ],
        });
      }),
  );

  it.effect("lists home and macOS local volumes", () =>
    Effect.gen(function* () {
      const mountOutput = [
        "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
        "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)",
        "/dev/disk4s1 on /Volumes/Work (apfs, local, journaled)",
      ].join("\n");

      const result = yield* readFilesystemRoots().pipe(
        Effect.provide(Layer.merge(NodeServices.layer, makeFakeSpawner(mountOutput))),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, "/Users/herki"),
      );

      expect(result).toEqual({
        homePath: "/Users/herki",
        roots: [
          { kind: "home", path: "/Users/herki" },
          { kind: "mount", path: "/" },
          { kind: "mount", path: "/Volumes/Work", label: "Work" },
        ],
      });
    }),
  );
});
