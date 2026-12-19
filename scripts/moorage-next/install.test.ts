// oxlint-disable effecttsgo/node-builtin-import -- Drives scripts/moorage-next/install.sh against a local fixture in an isolated HOME.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const tempRoots: Array<string> = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempRoot() {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "moorage-install-test-"));
  tempRoots.push(dir);
  return dir;
}

interface Fixture {
  readonly root: string;
  readonly fakeHome: string;
  readonly xdgConfigHome: string;
  readonly installRoot: string;
  readonly homeDir: string;
  readonly buildsRuntime: string;
  readonly buildsBin: string;
  readonly unitDir: string;
  readonly stubBin: string;
  readonly realToolsBin: string;
  readonly systemctlLog: string;
  readonly loginctlLog: string;
  readonly activeFlag: string;
  readonly lingerFile: string;
  readonly queueStatusFile: string;
  readonly failEnableBuildsFlag: string;
  readonly installerPath: string;
  readonly port: number;
  setLatestVersion: (version: string) => void;
  seedVersion: (
    version: string,
    options?: { readonly includeBuildShim?: boolean },
  ) => Promise<void>;
  runInstaller: (
    args?: ReadonlyArray<string>,
    options?: { readonly shell?: string },
  ) => Promise<{ readonly code: number | null; readonly output: string }>;
  close: () => Promise<void>;
}

async function createFixture(
  initialVersion: string,
  options?: { readonly includeBuildShim?: boolean },
): Promise<Fixture> {
  const root = await makeTempRoot();
  const fakeHome = NodePath.join(root, "user-home");
  const xdgConfigHome = NodePath.join(root, "xdg-config");
  const installRoot = NodePath.join(root, "moorage-next");
  const homeDir = NodePath.join(installRoot, "home");
  const buildsRuntime = NodePath.join(homeDir, "runtime", "builds");
  const buildsBin = NodePath.join(buildsRuntime, "bin");
  const unitDir = NodePath.join(xdgConfigHome, "systemd", "user");
  const stubBin = NodePath.join(root, "stub-bin");
  const realToolsBin = NodePath.join(root, "real-tools");
  const cargoBin = NodePath.join(fakeHome, ".cargo", "bin");
  const systemctlLog = NodePath.join(root, "systemctl.log");
  const loginctlLog = NodePath.join(root, "loginctl.log");
  const activeFlag = NodePath.join(root, "builds-active");
  const lingerFile = NodePath.join(root, "linger-state");
  const queueStatusFile = NodePath.join(root, "queue-status.txt");
  const failEnableBuildsFlag = NodePath.join(root, "fail-enable-builds");

  await NodeFSP.mkdir(fakeHome, { recursive: true });
  await NodeFSP.mkdir(xdgConfigHome, { recursive: true });
  await NodeFSP.mkdir(stubBin, { recursive: true });
  await NodeFSP.mkdir(realToolsBin, { recursive: true });
  await NodeFSP.mkdir(cargoBin, { recursive: true });

  await NodeFSP.writeFile(lingerFile, "no\n");
  await NodeFSP.writeFile(
    queueStatusFile,
    "mode: running\ndrainRemaining: 0\nrunning: 0\nwaiting: 0\n",
  );

  // Fake real cargo, dotnet, and installed-but-unused zsh on PATH / ~/.cargo/bin.
  await NodeFSP.writeFile(NodePath.join(cargoBin, "cargo"), "#!/bin/sh\necho real-cargo\n", {
    mode: 0o755,
  });
  await NodeFSP.writeFile(NodePath.join(realToolsBin, "dotnet"), "#!/bin/sh\necho real-dotnet\n", {
    mode: 0o755,
  });
  await NodeFSP.writeFile(NodePath.join(stubBin, "zsh"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });

  // Simulate this machine's ~/.profile where environment.d resets PATH near the end.
  await NodeFSP.writeFile(
    NodePath.join(fakeHome, ".profile"),
    [
      "# existing profile",
      'if [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi',
      `PATH="${realToolsBin}:/usr/local/bin:/usr/bin:/bin"`,
      "export PATH",
      "",
    ].join("\n"),
  );
  // Simulate ~/.bashrc prepending ~/.cargo/bin after inheriting PATH.
  await NodeFSP.writeFile(
    NodePath.join(fakeHome, ".bashrc"),
    ["# existing bashrc", 'export PATH="$HOME/.cargo/bin:$PATH"', ""].join("\n"),
  );
  await NodeFSP.writeFile(NodePath.join(fakeHome, ".zshrc"), "# existing zshrc\n");

  // Stub systemctl that logs every call and tracks moorage-next-builds.service active state.
  await NodeFSP.writeFile(
    NodePath.join(stubBin, "systemctl"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${systemctlLog}"
if [[ "\${1-}" == "--user" ]]; then
  shift
fi
case "\${1-}" in
  is-active)
    if [[ -f "${activeFlag}" ]]; then
      exit 0
    fi
    exit 3
    ;;
  enable)
    if [[ "\${2-}" == "moorage-next-builds.service" && -f "${failEnableBuildsFlag}" ]]; then
      exit 1
    fi
    exit 0
    ;;
  start|restart|try-restart)
    if [[ "\${2-}" == "moorage-next-builds.service" ]]; then
      : >"${activeFlag}"
    fi
    exit 0
    ;;
  disable)
    if [[ "$*" == *"moorage-next-builds.service"* ]]; then
      rm -f "${activeFlag}"
    fi
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`,
    { mode: 0o755 },
  );

  // Stub loginctl that mirrors enable-linger updating Linger=yes.
  await NodeFSP.writeFile(
    NodePath.join(stubBin, "loginctl"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${loginctlLog}"
case "\${1-}" in
  show-user)
    cat "${lingerFile}"
    exit 0
    ;;
  enable-linger)
    printf 'yes\\n' >"${lingerFile}"
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`,
    { mode: 0o755 },
  );

  let latestVersion = initialVersion;
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/repos/herki18/moorage-next/releases") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify([{ tag_name: `v${latestVersion}`, draft: false }]));
      return;
    }
    if (url.pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("ok");
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP listener address");
  }
  const origin = `http://127.0.0.1:${address.port}`;

  const source = await NodeFSP.readFile(
    NodePath.resolve(import.meta.dirname, "install.sh"),
    "utf8",
  );
  const installerPath = NodePath.join(root, "install.sh");
  await NodeFSP.writeFile(installerPath, source.replace(/https:\/\/(api\.)?github\.com/g, origin), {
    mode: 0o755,
  });

  const seedVersion = async (
    version: string,
    seedOptions?: { readonly includeBuildShim?: boolean },
  ) => {
    const versionDir = NodePath.join(homeDir, "runtime", "versions", version);
    await NodeFSP.mkdir(NodePath.join(versionDir, "lib"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(versionDir, "t3"),
      `#!/usr/bin/env bash
if [[ "\${1-}" == "--version" ]]; then
  echo "${version}"
  exit 0
fi
if [[ "\${1-}" == "service" && "\${2-}" == "install" ]]; then
  mkdir -p "${unitDir}"
  printf '[Unit]\\nDescription=Moorage Next server\\n[Service]\\nExecStart=%s __service-launcher\\n' "$0" >"${unitDir}/moorage-next.service"
  exit 0
fi
if [[ "\${1-}" == "build-service" && "\${2-}" == "queue" && "\${3-}" == "status" ]]; then
  cat "${queueStatusFile}"
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );
    if (seedOptions?.includeBuildShim !== false) {
      await NodeFSP.mkdir(NodePath.join(versionDir, "build-shim"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(versionDir, "build-shim", "t3-build-shim"),
        `#!/bin/sh\necho "shim-${version}:$0:$*"\n`,
        { mode: 0o755 },
      );
    }
    await NodeFSP.writeFile(NodePath.join(versionDir, "lib", "libatomic.so.1"), `lib-${version}`);
    await NodeFSP.writeFile(
      NodePath.join(versionDir, "lib", "libatomic.so.1.LICENSE"),
      `license-${version}`,
    );
    await NodeFSP.writeFile(NodePath.join(versionDir, ".install-complete"), version);
  };

  await seedVersion(initialVersion, options);

  const runInstaller = (
    args: ReadonlyArray<string> = [],
    runOptions?: { readonly shell?: string },
  ) =>
    new Promise<{ readonly code: number | null; readonly output: string }>((resolve, reject) => {
      const child = NodeChildProcess.spawn("bash", [installerPath, ...args], {
        env: {
          HOME: fakeHome,
          USER: "tester",
          SHELL: runOptions?.shell ?? "/bin/bash",
          PATH: `${stubBin}:/usr/local/bin:/usr/bin:/bin`,
          XDG_CONFIG_HOME: xdgConfigHome,
          XDG_RUNTIME_DIR: NodePath.join(root, "xdg-runtime"),
          MOORAGE_NEXT_ROOT: installRoot,
          MOORAGE_NEXT_PORT: String(address.port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    });

  return {
    root,
    fakeHome,
    xdgConfigHome,
    installRoot,
    homeDir,
    buildsRuntime,
    buildsBin,
    unitDir,
    stubBin,
    realToolsBin,
    systemctlLog,
    loginctlLog,
    activeFlag,
    lingerFile,
    queueStatusFile,
    failEnableBuildsFlag,
    installerPath,
    port: address.port,
    setLatestVersion: (version: string) => {
      latestVersion = version;
    },
    seedVersion,
    runInstaller,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "moorage-next install.sh builds",
  () => {
    it("installs independent unit, shims, and PATH blocks without a drop-in or extra zsh files", async () => {
      const fixture = await createFixture("0.1.17-nightly.20261218.10");
      try {
        const first = await fixture.runInstaller();
        expect(first.code, first.output).toBe(0);

        // 1. Independent systemd user unit and no server PATH drop-in.
        const buildsUnit = await NodeFSP.readFile(
          NodePath.join(fixture.unitDir, "moorage-next-builds.service"),
          "utf8",
        );
        expect(buildsUnit).toContain(`ExecStart=${fixture.buildsRuntime}/t3 build-service`);
        expect(buildsUnit).toContain("WantedBy=default.target");
        expect(buildsUnit).not.toContain("PartOf=");
        expect(buildsUnit).not.toContain("BindsTo=");
        await expect(
          NodeFSP.access(
            NodePath.join(fixture.unitDir, "moorage-next.service.d", "20-moorage-builds.conf"),
          ),
        ).rejects.toThrow();

        // 2. Stable copy + shims + owner CLI.
        expect(await NodeFSP.readlink(NodePath.join(fixture.buildsBin, "cargo"))).toBe(
          "../t3-build-shim",
        );
        expect(await NodeFSP.readlink(NodePath.join(fixture.buildsBin, "dotnet"))).toBe(
          "../t3-build-shim",
        );
        const cliWrapper = await NodeFSP.readFile(
          NodePath.join(fixture.buildsBin, "t3-build-service"),
          "utf8",
        );
        expect(cliWrapper).toContain(`exec '${fixture.buildsRuntime}/t3' build-service "$@"`);

        // 3. Linger check enabled and notes effect on other enabled user services.
        const loginctlCalls = await NodeFSP.readFile(fixture.loginctlLog, "utf8");
        expect(loginctlCalls).toContain("show-user");
        expect(loginctlCalls).toContain("enable-linger --no-ask-password");
        expect(first.output).toContain("other enabled user services at boot");

        const systemctlCalls = await NodeFSP.readFile(fixture.systemctlLog, "utf8");
        expect(systemctlCalls).toContain("--user daemon-reload");
        expect(systemctlCalls).toContain("--user enable moorage-next-builds.service");
        expect(systemctlCalls).toContain("--user start moorage-next-builds.service");
        expect(systemctlCalls).not.toContain("--user restart moorage-next.service");

        // 4. Real shell resolution checks:
        const loginShell = NodeChildProcess.spawnSync(
          "bash",
          ["-lc", "command -v cargo; command -v dotnet; command -v t3-build-service"],
          {
            encoding: "utf8",
            env: { HOME: fixture.fakeHome, PATH: "/usr/bin:/bin" },
          },
        );
        expect(loginShell.status, loginShell.stderr).toBe(0);
        expect(loginShell.stdout.trim().split("\n")).toEqual([
          NodePath.join(fixture.buildsBin, "cargo"),
          NodePath.join(fixture.buildsBin, "dotnet"),
          NodePath.join(fixture.buildsBin, "t3-build-service"),
        ]);

        const interactiveBash = NodeChildProcess.spawnSync(
          "bash",
          ["-ic", "command -v cargo; command -v dotnet"],
          {
            encoding: "utf8",
            env: { HOME: fixture.fakeHome, PATH: `${fixture.realToolsBin}:/usr/bin:/bin` },
          },
        );
        expect(interactiveBash.status, interactiveBash.stderr).toBe(0);
        expect(interactiveBash.stdout.trim().split("\n")).toEqual([
          NodePath.join(fixture.buildsBin, "cargo"),
          NodePath.join(fixture.buildsBin, "dotnet"),
        ]);

        // 5. Existing ~/.zshrc is updated, while absent ~/.zprofile is not created just because zsh is on PATH.
        const zshrc = await NodeFSP.readFile(NodePath.join(fixture.fakeHome, ".zshrc"), "utf8");
        expect(countOccurrences(zshrc, "# >>> moorage-next-builds >>>")).toBe(1);
        await expect(
          NodeFSP.access(NodePath.join(fixture.fakeHome, ".zprofile")),
        ).rejects.toThrow();
      } finally {
        await fixture.close();
      }
    });

    it("repairs idempotently, moves PATH blocks to the end, cleans legacy drop-in and staging, and uninstalls cleanly", async () => {
      const fixture = await createFixture("0.1.17-nightly.20261218.10");
      try {
        expect((await fixture.runInstaller()).code).toBe(0);

        // Break a shim, append ~/.cargo/bin after our block, duplicate the block, and leave a legacy drop-in + stale staging dir.
        await NodeFSP.unlink(NodePath.join(fixture.buildsBin, "cargo"));
        await NodeFSP.symlink("/broken/target", NodePath.join(fixture.buildsBin, "cargo"));
        const profilePath = NodePath.join(fixture.fakeHome, ".profile");
        const originalProfile = await NodeFSP.readFile(profilePath, "utf8");
        await NodeFSP.writeFile(
          profilePath,
          `${originalProfile}\nexport PATH="$HOME/.cargo/bin:$PATH"\n# >>> moorage-next-builds >>>\nexport PATH="/stale:$PATH"\n# <<< moorage-next-builds <<<\nexport PATH="$HOME/.cargo/bin:$PATH"\n`,
        );
        const legacyDropinDir = NodePath.join(fixture.unitDir, "moorage-next.service.d");
        const legacyDropin = NodePath.join(legacyDropinDir, "20-moorage-builds.conf");
        await NodeFSP.mkdir(legacyDropinDir, { recursive: true });
        await NodeFSP.writeFile(legacyDropin, '[Service]\nEnvironment="PATH=/stale"\n');
        const staleStaging = NodePath.join(fixture.buildsRuntime, ".staging-leftover");
        await NodeFSP.mkdir(staleStaging, { recursive: true });

        const beforeRepairInode = (await NodeFSP.stat(NodePath.join(fixture.buildsRuntime, "t3")))
          .ino;
        await NodeFSP.writeFile(fixture.systemctlLog, "");

        // Re-run on same version: repairs shim, moves block to end, removes legacy drop-in and stale staging, keeps t3 inode.
        const repair = await fixture.runInstaller();
        expect(repair.code, repair.output).toBe(0);
        expect(await NodeFSP.readlink(NodePath.join(fixture.buildsBin, "cargo"))).toBe(
          "../t3-build-shim",
        );
        expect((await NodeFSP.stat(NodePath.join(fixture.buildsRuntime, "t3"))).ino).toBe(
          beforeRepairInode,
        );
        await expect(NodeFSP.access(legacyDropin)).rejects.toThrow();
        await expect(NodeFSP.access(staleStaging)).rejects.toThrow();

        const repairedProfile = await NodeFSP.readFile(profilePath, "utf8");
        expect(countOccurrences(repairedProfile, "# >>> moorage-next-builds >>>")).toBe(1);
        expect(repairedProfile).not.toContain("/stale");
        expect(repairedProfile.trimEnd().endsWith("# <<< moorage-next-builds <<<")).toBe(true);
        const postRepairCargo = NodeChildProcess.spawnSync("bash", ["-lc", "command -v cargo"], {
          encoding: "utf8",
          env: { HOME: fixture.fakeHome, PATH: "/usr/bin:/bin" },
        });
        expect(postRepairCargo.stdout.trim()).toBe(NodePath.join(fixture.buildsBin, "cargo"));

        // Second no-op repair: neither service is restarted.
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const secondRepair = await fixture.runInstaller();
        expect(secondRepair.code, secondRepair.output).toBe(0);
        const secondRepairSystemctl = await NodeFSP.readFile(fixture.systemctlLog, "utf8");
        expect(secondRepairSystemctl).not.toContain("restart moorage-next-builds.service");
        expect(secondRepairSystemctl).not.toContain("restart moorage-next.service");

        // Binary upgrade: swaps builds/t3 atomically and relies on self-restart (no systemctl restart).
        await fixture.seedVersion("0.1.17-nightly.20261218.20");
        fixture.setLatestVersion("0.1.17-nightly.20261218.20");
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const beforeUpgradeInode = (await NodeFSP.stat(NodePath.join(fixture.buildsRuntime, "t3")))
          .ino;

        const binaryUpgrade = await fixture.runInstaller();
        expect(binaryUpgrade.code, binaryUpgrade.output).toBe(0);
        expect((await NodeFSP.stat(NodePath.join(fixture.buildsRuntime, "t3"))).ino).not.toBe(
          beforeUpgradeInode,
        );
        expect(
          (
            await NodeFSP.readFile(
              NodePath.join(fixture.buildsRuntime, ".install-complete"),
              "utf8",
            )
          ).trim(),
        ).toBe("0.1.17-nightly.20261218.20");
        expect(await NodeFSP.readFile(fixture.systemctlLog, "utf8")).not.toContain(
          "restart moorage-next-builds.service",
        );

        // Unit-file change while busy leaves the service running; when idle uses try-restart.
        const buildsUnitPath = NodePath.join(fixture.unitDir, "moorage-next-builds.service");
        await NodeFSP.writeFile(buildsUnitPath, "[Unit]\nDescription=stale\n");
        await NodeFSP.writeFile(
          fixture.queueStatusFile,
          "mode: running\ndrainRemaining: 0\nrunning: 1\nwaiting: 0\n",
        );
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const busyUnitRepair = await fixture.runInstaller();
        expect(busyUnitRepair.code, busyUnitRepair.output).toBe(0);
        expect(busyUnitRepair.output).toContain("left running while builds are active");
        expect(await NodeFSP.readFile(fixture.systemctlLog, "utf8")).not.toContain(
          "try-restart moorage-next-builds.service",
        );

        await NodeFSP.writeFile(buildsUnitPath, "[Unit]\nDescription=stale\n");
        await NodeFSP.writeFile(
          fixture.queueStatusFile,
          "mode: running\ndrainRemaining: 0\nrunning: 0\nwaiting: 0\n",
        );
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const idleUnitRepair = await fixture.runInstaller();
        expect(idleUnitRepair.code, idleUnitRepair.output).toBe(0);
        expect(await NodeFSP.readFile(fixture.systemctlLog, "utf8")).toContain(
          "--user try-restart moorage-next-builds.service",
        );

        // Uninstall builds: removes unit, shims, and PATH blocks, keeping user profile lines.
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const uninstall = await fixture.runInstaller(["--uninstall-builds"]);
        expect(uninstall.code, uninstall.output).toBe(0);
        expect(await NodeFSP.readFile(fixture.systemctlLog, "utf8")).toContain(
          "--user disable --now moorage-next-builds.service",
        );
        await expect(NodeFSP.access(buildsUnitPath)).rejects.toThrow();
        await expect(NodeFSP.access(fixture.buildsRuntime)).rejects.toThrow();

        for (const file of [".profile", ".bashrc", ".zshrc"]) {
          const text = await NodeFSP.readFile(NodePath.join(fixture.fakeHome, file), "utf8");
          expect(text).not.toContain("# >>> moorage-next-builds >>>");
        }
        expect(await NodeFSP.readFile(profilePath, "utf8")).toContain("# existing profile");
        expect(
          await NodeFSP.readFile(NodePath.join(fixture.fakeHome, ".bashrc"), "utf8"),
        ).toContain("# existing bashrc");

        const postUninstallDotnet = NodeChildProcess.spawnSync(
          "bash",
          ["-lc", "command -v dotnet"],
          {
            encoding: "utf8",
            env: { HOME: fixture.fakeHome, PATH: "/usr/bin:/bin" },
          },
        );
        expect(postUninstallDotnet.stdout.trim()).toBe(
          NodePath.join(fixture.realToolsBin, "dotnet"),
        );
      } finally {
        await fixture.close();
      }
    });

    it("skips build service when release has no build-shim and warns without rolling back the server on build-service errors", async () => {
      const fixture = await createFixture("0.1.17-nightly.20261218.10", {
        includeBuildShim: false,
      });
      try {
        // Release without build-shim/ succeeds and skips build service cleanly.
        const skipped = await fixture.runInstaller();
        expect(skipped.code, skipped.output).toBe(0);
        expect(skipped.output).toContain("does not include the build service; skipping");
        await expect(
          NodeFSP.access(NodePath.join(fixture.unitDir, "moorage-next-builds.service")),
        ).rejects.toThrow();

        // Simulate migrating from an old non-launcher unit where server answers OK, then install_builds fails.
        await fixture.seedVersion("0.1.17-nightly.20261218.20", { includeBuildShim: true });
        fixture.setLatestVersion("0.1.17-nightly.20261218.20");
        await NodeFSP.mkdir(NodePath.join(fixture.homeDir, "userdata"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(fixture.unitDir, "moorage-next.service"),
          "[Unit]\nDescription=old\n[Service]\nExecStart=/old/node server.js\n",
        );
        await NodeFSP.writeFile(fixture.failEnableBuildsFlag, "1");

        const warned = await fixture.runInstaller();
        expect(warned.code, warned.output).toBe(0);
        expect(warned.output).toContain("warning: build service setup failed");
        expect(warned.output).not.toContain("Putting the old setup back");
        // New launcher unit remains in place because answers succeeded before install_builds ran.
        const installedUnit = await NodeFSP.readFile(
          NodePath.join(fixture.unitDir, "moorage-next.service"),
          "utf8",
        );
        expect(installedUnit).toContain("__service-launcher");
      } finally {
        await fixture.close();
      }
    });

    it("preserves symlinked dotfiles, non-UTF-8 bytes, CRLF endings, and refuses to corrupt unmatched markers", async () => {
      const fixture = await createFixture("0.1.17-nightly.20261218.10");
      try {
        // Replace ~/.bashrc with a symlink to a dotfile containing non-UTF-8 bytes (0xe9) and CRLF endings.
        const dotfilesDir = NodePath.join(fixture.root, "dotfiles");
        await NodeFSP.mkdir(dotfilesDir, { recursive: true });
        const realBashrc = NodePath.join(dotfilesDir, "bashrc");
        const rawBashrc = Buffer.concat([
          Buffer.from("# caf"),
          Buffer.from([0xe9]),
          Buffer.from("\r\nexport KEEP_CRLF=1\r\n"),
        ]);
        await NodeFSP.writeFile(realBashrc, rawBashrc);
        const bashrcLink = NodePath.join(fixture.fakeHome, ".bashrc");
        await NodeFSP.unlink(bashrcLink);
        await NodeFSP.symlink(realBashrc, bashrcLink);

        // Put an orphan start marker before a user line and a later valid block in ~/.profile.
        const profilePath = NodePath.join(fixture.fakeHome, ".profile");
        const malformedProfile = [
          "# existing profile",
          "# >>> moorage-next-builds >>>",
          "export USER_LINE_MUST_SURVIVE=1",
          "# >>> moorage-next-builds >>>",
          'export PATH="/old:$PATH"',
          "# <<< moorage-next-builds <<<",
          "",
        ].join("\n");
        await NodeFSP.writeFile(profilePath, malformedProfile);

        const installed = await fixture.runInstaller();
        expect(installed.code, installed.output).toBe(0);
        expect(installed.output).toContain("unmatched moorage-next-builds markers");

        // Unmatched markers file is left completely untouched.
        expect(await NodeFSP.readFile(profilePath, "utf8")).toBe(malformedProfile);

        // Symlinked dotfile stays a symlink, keeps raw non-UTF-8 bytes & CRLF, and gains the PATH block.
        expect((await NodeFSP.lstat(bashrcLink)).isSymbolicLink()).toBe(true);
        expect(await NodeFSP.readlink(bashrcLink)).toBe(realBashrc);
        const updatedRaw = await NodeFSP.readFile(realBashrc);
        expect(updatedRaw.subarray(0, rawBashrc.length).equals(rawBashrc)).toBe(true);
        expect(updatedRaw.toString("latin1")).toContain("# >>> moorage-next-builds >>>");

        // Uninstall restores the exact original bytes of the symlinked dotfile and preserves the symlink & unmatched ~/.profile.
        const uninstalled = await fixture.runInstaller(["--uninstall-builds"]);
        expect(uninstalled.code, uninstalled.output).toBe(0);
        expect((await NodeFSP.lstat(bashrcLink)).isSymbolicLink()).toBe(true);
        expect((await NodeFSP.readFile(realBashrc)).equals(rawBashrc)).toBe(true);
        expect(await NodeFSP.readFile(profilePath, "utf8")).toBe(malformedProfile);
      } finally {
        await fixture.close();
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "scripts/moorage-next/install-windows.ps1",
  () => {
    const psInstaller = NodePath.resolve(import.meta.dirname, "install-windows.ps1");

    const runPowerShell = (args: ReadonlyArray<string>) => {
      const res = NodeChildProcess.spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args],
        { encoding: "utf8" },
      );
      return {
        code: res.status,
        output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
      };
    };

    it("installs builds idempotently, updates via rename-then-copy, warns on builds failure, and removes cleanly with -UninstallBuilds", async () => {
      const root = await makeTempRoot();
      const suffix = `${process.pid}-${NodePath.basename(root)}`;
      const taskName = `Moorage Next Builds Test ${suffix}`;
      const regKey = `HKCU:\\Software\\MoorageNextBuildsTest-${suffix}`;
      const regSubKey = `Software\\MoorageNextBuildsTest-${suffix}`;
      const installRoot = NodePath.join(root, "MoorageNext");
      const buildsDir = NodePath.join(installRoot, "home", "runtime", "builds");
      const buildsBin = NodePath.join(buildsDir, "bin");

      const seedRelease = async (version: string, includeShim = true) => {
        const dir = NodePath.join(root, "releases", version);
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(dir, "t3.exe"), `t3-${version}`);
        if (includeShim) {
          await NodeFSP.mkdir(NodePath.join(dir, "build-shim"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "build-shim", "t3-build-shim.exe"),
            `shim-${version}`,
          );
        }
        return dir;
      };

      try {
        // Seed isolated test registry key with an unexpanded %USERPROFILE% entry.
        const seedReg = runPowerShell([
          "-Command",
          `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${regSubKey}'); $k.SetValue('Path', '%USERPROFILE%\\.cargo\\bin;C:\\Program Files\\dotnet', [Microsoft.Win32.RegistryValueKind]::ExpandString); $k.Dispose()`,
        ]);
        expect(seedReg.code, seedReg.output).toBe(0);

        const rel1 = await seedRelease("0.1.17-nightly.20261218.10");
        const baseArgs = [
          "-File",
          psInstaller,
          "-BuildsOnly",
          "-RootDir",
          installRoot,
          "-BuildsTaskName",
          taskName,
          "-PathRegistryKey",
          regKey,
          "-ReleaseDir",
          rel1,
          "-ReleaseVersion",
          "0.1.17-nightly.20261218.10",
          "-SkipStartBuildsTask",
          "-DisableBuildsTask",
          "-SkipBroadcast",
        ];

        // Run twice to verify idempotency (one task, one PATH entry, copies not symlinks).
        const first = runPowerShell(baseArgs);
        expect(first.code, first.output).toBe(0);
        expect(first.output).toContain("machine PATH");
        const second = runPowerShell(baseArgs);
        expect(second.code, second.output).toBe(0);

        expect((await NodeFSP.lstat(NodePath.join(buildsBin, "cargo.exe"))).isSymbolicLink()).toBe(
          false,
        );
        expect((await NodeFSP.lstat(NodePath.join(buildsBin, "dotnet.exe"))).isSymbolicLink()).toBe(
          false,
        );
        expect(await NodeFSP.readFile(NodePath.join(buildsBin, "cargo.exe"), "utf8")).toBe(
          "shim-0.1.17-nightly.20261218.10",
        );
        expect(
          await NodeFSP.readFile(NodePath.join(buildsBin, "t3-build-service.cmd"), "utf8"),
        ).toContain('"%~dp0..\\t3.exe" build-service %*');

        // Registry PATH has buildsBin prepended once and preserves unexpanded %USERPROFILE% + ExpandString kind.
        const regCheck = runPowerShell([
          "-Command",
          `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${regSubKey}'); $v = $k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $kind = $k.GetValueKind('Path'); $k.Dispose(); Write-Output "$kind|$v"`,
        ]);
        expect(regCheck.code, regCheck.output).toBe(0);
        const [kind, rawPath] = regCheck.output.trim().split("|");
        expect(kind).toBe("ExpandString");
        expect(rawPath).toBe(`${buildsBin};%USERPROFILE%\\.cargo\\bin;C:\\Program Files\\dotnet`);

        // Exactly one scheduled task is registered disabled (so tests never fire) with conhost --headless and logon/repeating triggers.
        const taskCheck = runPowerShell([
          "-Command",
          `$t = @(Get-ScheduledTask -TaskName '${taskName}'); Write-Output "$($t.Count)|$($t[0].State)"; Export-ScheduledTask -TaskName '${taskName}'`,
        ]);
        expect(taskCheck.code, taskCheck.output).toBe(0);
        expect(
          taskCheck.output.startsWith("1|Disabled\r\n") ||
            taskCheck.output.startsWith("1|Disabled\n"),
          taskCheck.output,
        ).toBe(true);
        expect(taskCheck.output).toContain("<Enabled>false</Enabled>");
        expect(taskCheck.output).toContain("conhost.exe");
        expect(taskCheck.output).toContain("--headless");
        expect(taskCheck.output).toContain("build-service");
        expect(taskCheck.output).toContain("LogonTrigger");
        expect(taskCheck.output).toContain("IgnoreNew");

        // Upgrade to a newer version replaces executables via rename-then-copy with a new inode.
        const beforeIno = (await NodeFSP.stat(NodePath.join(buildsDir, "t3.exe"))).ino;
        const rel2 = await seedRelease("0.1.17-nightly.20261218.20");
        const upgraded = runPowerShell([
          "-File",
          psInstaller,
          "-BuildsOnly",
          "-RootDir",
          installRoot,
          "-BuildsTaskName",
          taskName,
          "-PathRegistryKey",
          regKey,
          "-ReleaseDir",
          rel2,
          "-ReleaseVersion",
          "0.1.17-nightly.20261218.20",
          "-SkipStartBuildsTask",
          "-DisableBuildsTask",
          "-SkipBroadcast",
        ]);
        expect(upgraded.code, upgraded.output).toBe(0);
        expect((await NodeFSP.stat(NodePath.join(buildsDir, "t3.exe"))).ino).not.toBe(beforeIno);
        expect(await NodeFSP.readFile(NodePath.join(buildsDir, "t3.exe"), "utf8")).toBe(
          "t3-0.1.17-nightly.20261218.20",
        );
        expect(await NodeFSP.readFile(NodePath.join(buildsBin, "cargo.exe"), "utf8")).toBe(
          "shim-0.1.17-nightly.20261218.20",
        );

        // Failure in the builds part warns and exits 0 (leaving the server running).
        const failedBuilds = runPowerShell([
          "-File",
          psInstaller,
          "-BuildsOnly",
          "-RootDir",
          installRoot,
          "-BuildsTaskName",
          taskName,
          "-PathRegistryKey",
          "INVALID_HIVE:\\Nope",
          "-ReleaseDir",
          rel2,
          "-ReleaseVersion",
          "0.1.17-nightly.20261218.20",
          "-SkipStartBuildsTask",
          "-DisableBuildsTask",
          "-SkipBroadcast",
        ]);
        expect(failedBuilds.code, failedBuilds.output).toBe(0);
        expect(failedBuilds.output).toContain("build service setup failed");

        // Native command stderr (invalid task name -> schtasks /Create writes to stderr) is captured cleanly under PowerShell 5.1.
        const badTask = runPowerShell([
          "-File",
          psInstaller,
          "-BuildsOnly",
          "-RootDir",
          installRoot,
          "-BuildsTaskName",
          "Invalid:Task*Name?",
          "-PathRegistryKey",
          regKey,
          "-ReleaseDir",
          rel2,
          "-ReleaseVersion",
          "0.1.17-nightly.20261218.20",
          "-SkipStartBuildsTask",
          "-DisableBuildsTask",
          "-SkipBroadcast",
        ]);
        expect(badTask.code, badTask.output).toBe(0);
        expect(badTask.output).toContain("schtasks /Create failed");

        // -UninstallBuilds removes the task, PATH entry, and runtime\builds directory.
        const removed = runPowerShell([
          "-File",
          psInstaller,
          "-UninstallBuilds",
          "-RootDir",
          installRoot,
          "-BuildsTaskName",
          taskName,
          "-PathRegistryKey",
          regKey,
          "-SkipBroadcast",
        ]);
        expect(removed.code, removed.output).toBe(0);
        await expect(NodeFSP.access(buildsDir)).rejects.toThrow();

        const afterTask = runPowerShell([
          "-Command",
          `@(Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue).Count`,
        ]);
        expect(afterTask.output.trim()).toBe("0");

        const afterReg = runPowerShell([
          "-Command",
          `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${regSubKey}'); $v = $k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $k.Dispose(); Write-Output $v`,
        ]);
        expect(afterReg.output.trim()).toBe("%USERPROFILE%\\.cargo\\bin;C:\\Program Files\\dotnet");
      } finally {
        runPowerShell([
          "-Command",
          `Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue; Remove-Item -Path '${regKey}' -Recurse -Force -ErrorAction SilentlyContinue`,
        ]);
      }
    });
  },
);
