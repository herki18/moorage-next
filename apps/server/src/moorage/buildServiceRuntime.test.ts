// oxlint-disable effecttsgo/node-builtin-import -- tests the Node-only service launcher helper directly
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  buildServiceBinDir,
  buildServiceRuntimeDir,
  linkStandIns,
  prependBuildServiceBinToPath,
  refreshBuildServiceRuntime,
} from "./buildServiceRuntime.ts";

const tempDirs: Array<string> = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempBaseDir() {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "moorage-builds-runtime-"));
  tempDirs.push(dir);
  return dir;
}

async function seedVersion(
  baseDir: string,
  version: string,
  options?: { readonly includeShim?: boolean },
) {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  await NodeFSP.mkdir(NodePath.join(versionDir, "lib"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(versionDir, "t3"), `t3-${version}`);
  await NodeFSP.writeFile(NodePath.join(versionDir, "lib", "libatomic.so.1"), `lib-${version}`);
  await NodeFSP.writeFile(
    NodePath.join(versionDir, "lib", "libatomic.so.1.LICENSE"),
    `license-${version}`,
  );
  if (options?.includeShim !== false) {
    await NodeFSP.mkdir(NodePath.join(versionDir, "build-shim"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(versionDir, "build-shim", "t3-build-shim"),
      `shim-${version}`,
    );
  }
}

async function seedInstalledBuilds(baseDir: string, version: string) {
  const buildsDir = buildServiceRuntimeDir(baseDir);
  await NodeFSP.mkdir(NodePath.join(buildsDir, "lib"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(buildsDir, "t3"), `t3-${version}`);
  await NodeFSP.writeFile(NodePath.join(buildsDir, "t3-build-shim"), `shim-${version}`);
  await NodeFSP.writeFile(NodePath.join(buildsDir, "lib", "libatomic.so.1"), `lib-${version}`);
  await NodeFSP.writeFile(NodePath.join(buildsDir, ".install-complete"), `${version}\n`);
  return buildsDir;
}

describe("refreshBuildServiceRuntime", () => {
  it("atomically replaces t3, libatomic, and t3-build-shim on a newer Linux release", async () => {
    const baseDir = await makeTempBaseDir();
    const buildsDir = await seedInstalledBuilds(baseDir, "0.1.17-nightly.20261218.10");
    const staleStaging = NodePath.join(buildsDir, ".staging-abandoned");
    await NodeFSP.mkdir(staleStaging, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(staleStaging, "leftover"), "stale");
    await seedVersion(baseDir, "0.1.17-nightly.20261218.20");

    const beforeInode = (await NodeFSP.stat(NodePath.join(buildsDir, "t3"))).ino;
    const refreshed = await refreshBuildServiceRuntime(baseDir, "0.1.17-nightly.20261218.20", {
      platform: "linux",
    });

    expect(refreshed).toBe(true);
    await expect(NodeFSP.access(staleStaging)).rejects.toThrow();
    expect((await NodeFSP.stat(NodePath.join(buildsDir, "t3"))).ino).not.toBe(beforeInode);
    expect(await NodeFSP.readFile(NodePath.join(buildsDir, "t3"), "utf8")).toBe(
      "t3-0.1.17-nightly.20261218.20",
    );
    expect(await NodeFSP.readFile(NodePath.join(buildsDir, "t3-build-shim"), "utf8")).toBe(
      "shim-0.1.17-nightly.20261218.20",
    );
    expect(await NodeFSP.readFile(NodePath.join(buildsDir, "lib", "libatomic.so.1"), "utf8")).toBe(
      "lib-0.1.17-nightly.20261218.20",
    );
    expect(
      await NodeFSP.readFile(NodePath.join(buildsDir, "lib", "libatomic.so.1.LICENSE"), "utf8"),
    ).toBe("license-0.1.17-nightly.20261218.20");
    expect(
      (await NodeFSP.readFile(NodePath.join(buildsDir, ".install-complete"), "utf8")).trim(),
    ).toBe("0.1.17-nightly.20261218.20");
  });

  it("lays down the stand-ins at a later server start when that failed during the update", async () => {
    const baseDir = await makeTempBaseDir();
    const buildsDir = await seedInstalledBuilds(baseDir, "0.1.17-nightly.20261218.10");
    await seedVersion(baseDir, "0.1.17-nightly.20261218.20");
    const works = NodePath.join(baseDir, "works");
    const linked = NodePath.join(baseDir, "linked");
    await NodeFSP.writeFile(
      NodePath.join(
        baseDir,
        "runtime/versions/0.1.17-nightly.20261218.20/build-shim/t3-build-shim",
      ),
      `#!/bin/sh\n[ -e '${works}' ] || exit 1\necho "$1" >> '${linked}'\n`,
    );
    const refresh = () =>
      refreshBuildServiceRuntime(baseDir, "0.1.17-nightly.20261218.20", { platform: "linux" });

    expect(await refresh()).toBe(true);
    expect(await refresh()).toBe(false);
    await linkStandIns(baseDir);
    await NodeFSP.writeFile(works, "");
    await linkStandIns(baseDir);
    await linkStandIns(baseDir);
    expect(await NodeFSP.readFile(linked, "utf8")).toBe("link\n");
    expect(await NodeFSP.readdir(buildsDir)).not.toContain(".links-pending");
  });

  it("does nothing when builds are not installed, on non-Linux, on downgrades, or when shim is absent", async () => {
    const baseDir = await makeTempBaseDir();
    await seedVersion(baseDir, "0.1.17-nightly.20261218.20");
    expect(
      await refreshBuildServiceRuntime(baseDir, "0.1.17-nightly.20261218.20", {
        platform: "linux",
      }),
    ).toBe(false);

    const buildsDir = await seedInstalledBuilds(baseDir, "0.1.17-nightly.20261218.20");
    await seedVersion(baseDir, "0.1.17-nightly.20261218.10");
    await seedVersion(baseDir, "0.1.17-nightly.20261218.30", { includeShim: false });

    expect(
      await refreshBuildServiceRuntime(baseDir, "0.1.17-nightly.20261218.10", {
        platform: "linux",
      }),
    ).toBe(false);
    expect(
      await refreshBuildServiceRuntime(baseDir, "0.1.17-nightly.20261218.30", {
        platform: "linux",
      }),
    ).toBe(false);
    expect(
      await refreshBuildServiceRuntime(baseDir, "0.1.17-nightly.20261218.25", {
        platform: "win32",
      }),
    ).toBe(false);
    expect(await NodeFSP.readFile(NodePath.join(buildsDir, "t3"), "utf8")).toBe(
      "t3-0.1.17-nightly.20261218.20",
    );
  });

  it("prepends runtime/builds/bin to PATH on Linux only when that folder exists", async () => {
    const baseDir = await makeTempBaseDir();
    const binDir = buildServiceBinDir(baseDir);

    const missingEnv: NodeJS.ProcessEnv = { PATH: "/home/u/.cargo/bin:/usr/bin" };
    expect(await prependBuildServiceBinToPath(missingEnv, baseDir, { platform: "linux" })).toBe(
      false,
    );
    expect(missingEnv.PATH).toBe("/home/u/.cargo/bin:/usr/bin");

    await NodeFSP.mkdir(binDir, { recursive: true });

    const nonLinuxEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    expect(await prependBuildServiceBinToPath(nonLinuxEnv, baseDir, { platform: "darwin" })).toBe(
      false,
    );
    expect(nonLinuxEnv.PATH).toBe("/usr/bin");

    const linuxEnv: NodeJS.ProcessEnv = { PATH: `/home/u/.cargo/bin:${binDir}:/usr/bin` };
    expect(await prependBuildServiceBinToPath(linuxEnv, baseDir, { platform: "linux" })).toBe(true);
    expect(linuxEnv.PATH).toBe(`${binDir}:/home/u/.cargo/bin:/usr/bin`);
    expect(await prependBuildServiceBinToPath(linuxEnv, baseDir, { platform: "linux" })).toBe(
      false,
    );
  });
});
