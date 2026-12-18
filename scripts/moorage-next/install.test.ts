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
  readonly installerPath: string;
  readonly port: number;
  setLatestVersion: (version: string) => void;
  seedVersion: (version: string) => Promise<void>;
  runInstaller: (
    args?: ReadonlyArray<string>,
  ) => Promise<{ readonly code: number | null; readonly output: string }>;
  close: () => Promise<void>;
}

async function createFixture(initialVersion: string): Promise<Fixture> {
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

  // Fake real cargo and dotnet on PATH / ~/.cargo/bin.
  await NodeFSP.writeFile(NodePath.join(cargoBin, "cargo"), "#!/bin/sh\necho real-cargo\n", {
    mode: 0o755,
  });
  await NodeFSP.writeFile(NodePath.join(realToolsBin, "dotnet"), "#!/bin/sh\necho real-dotnet\n", {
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
  show-environment)
    printf 'HOME=%s\\nPATH=%s:/usr/local/bin:/usr/bin:/bin\\n' "${fakeHome}" "${realToolsBin}"
    exit 0
    ;;
  is-active)
    if [[ -f "${activeFlag}" ]]; then
      exit 0
    fi
    exit 3
    ;;
  start|restart)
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

  const seedVersion = async (version: string) => {
    const versionDir = NodePath.join(homeDir, "runtime", "versions", version);
    await NodeFSP.mkdir(NodePath.join(versionDir, "lib"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(versionDir, "build-shim"), { recursive: true });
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
    await NodeFSP.writeFile(
      NodePath.join(versionDir, "build-shim", "t3-build-shim"),
      `#!/bin/sh\necho "shim-${version}:$0:$*"\n`,
      { mode: 0o755 },
    );
    await NodeFSP.writeFile(NodePath.join(versionDir, "lib", "libatomic.so.1"), `lib-${version}`);
    await NodeFSP.writeFile(
      NodePath.join(versionDir, "lib", "libatomic.so.1.LICENSE"),
      `license-${version}`,
    );
    await NodeFSP.writeFile(NodePath.join(versionDir, ".install-complete"), version);
  };

  await seedVersion(initialVersion);

  const runInstaller = (args: ReadonlyArray<string> = []) =>
    new Promise<{ readonly code: number | null; readonly output: string }>((resolve, reject) => {
      const child = NodeChildProcess.spawn("bash", [installerPath, ...args], {
        env: {
          HOME: fakeHome,
          USER: "tester",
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
    it("installs independent unit, shims, drop-in, PATH blocks, and resolves cargo/dotnet across shells", async () => {
      const fixture = await createFixture("0.1.17-nightly.20261218.10");
      try {
        const first = await fixture.runInstaller();
        expect(first.code, first.output).toBe(0);

        // 1. Independent systemd user unit.
        const buildsUnit = await NodeFSP.readFile(
          NodePath.join(fixture.unitDir, "moorage-next-builds.service"),
          "utf8",
        );
        expect(buildsUnit).toContain(`ExecStart=${fixture.buildsRuntime}/t3 build-service`);
        expect(buildsUnit).toContain("WantedBy=default.target");
        expect(buildsUnit).not.toContain("PartOf=");
        expect(buildsUnit).not.toContain("BindsTo=");

        // 2. Server drop-in puts shims first on PATH for provider processes (including Claude non-login bash).
        const dropin = await NodeFSP.readFile(
          NodePath.join(fixture.unitDir, "moorage-next.service.d", "20-moorage-builds.conf"),
          "utf8",
        );
        const pathMatch = /^Environment="PATH=([^"]+)"$/m.exec(dropin);
        expect(pathMatch).not.toBeNull();
        const serverPath = pathMatch![1]!;
        expect(serverPath.startsWith(`${fixture.buildsBin}:`)).toBe(true);

        // 3. Stable copy + shims + owner CLI.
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

        // 4. Linger check mirrored and unit enabled + started.
        const loginctlCalls = await NodeFSP.readFile(fixture.loginctlLog, "utf8");
        expect(loginctlCalls).toContain("show-user");
        expect(loginctlCalls).toContain("enable-linger --no-ask-password");

        const systemctlCalls = await NodeFSP.readFile(fixture.systemctlLog, "utf8");
        expect(systemctlCalls).toContain("--user daemon-reload");
        expect(systemctlCalls).toContain("--user enable moorage-next-builds.service");
        expect(systemctlCalls).toContain("--user start moorage-next-builds.service");
        expect(systemctlCalls).toContain("--user restart moorage-next.service");

        // 5. Real shell resolution checks:
        // Login shell (Codex/Cursor/SSH) even after ~/.profile's environment.d PATH reset:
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

        // Interactive non-login bash (terminal) even when ~/.bashrc prepends ~/.cargo/bin:
        const interactiveBash = NodeChildProcess.spawnSync(
          "bash",
          ["-ic", "command -v cargo; command -v dotnet"],
          {
            encoding: "utf8",
            env: { HOME: fixture.fakeHome, PATH: serverPath },
          },
        );
        expect(interactiveBash.status, interactiveBash.stderr).toBe(0);
        expect(interactiveBash.stdout.trim().split("\n")).toEqual([
          NodePath.join(fixture.buildsBin, "cargo"),
          NodePath.join(fixture.buildsBin, "dotnet"),
        ]);

        // Non-login non-interactive bash (Claude Code inheriting moorage-next.service drop-in PATH):
        const nonLoginBash = NodeChildProcess.spawnSync(
          "bash",
          ["-c", "command -v cargo; command -v dotnet"],
          {
            encoding: "utf8",
            env: { HOME: fixture.fakeHome, PATH: serverPath },
          },
        );
        expect(nonLoginBash.status, nonLoginBash.stderr).toBe(0);
        expect(nonLoginBash.stdout.trim().split("\n")).toEqual([
          NodePath.join(fixture.buildsBin, "cargo"),
          NodePath.join(fixture.buildsBin, "dotnet"),
        ]);

        // Zsh profiles updated because ~/.zshrc was present.
        const zshrc = await NodeFSP.readFile(NodePath.join(fixture.fakeHome, ".zshrc"), "utf8");
        const zprofile = await NodeFSP.readFile(
          NodePath.join(fixture.fakeHome, ".zprofile"),
          "utf8",
        );
        expect(countOccurrences(zshrc, "# >>> moorage-next-builds >>>")).toBe(1);
        expect(countOccurrences(zprofile, "# >>> moorage-next-builds >>>")).toBe(1);
      } finally {
        await fixture.close();
      }
    });

    it("repairs idempotently without duplicating blocks, restarts only when idle, and uninstalls cleanly", async () => {
      const fixture = await createFixture("0.1.17-nightly.20261218.10");
      try {
        expect((await fixture.runInstaller()).code).toBe(0);

        // Break a shim and duplicate the PATH block in ~/.profile.
        await NodeFSP.unlink(NodePath.join(fixture.buildsBin, "cargo"));
        await NodeFSP.symlink("/broken/target", NodePath.join(fixture.buildsBin, "cargo"));
        const profilePath = NodePath.join(fixture.fakeHome, ".profile");
        const originalProfile = await NodeFSP.readFile(profilePath, "utf8");
        await NodeFSP.writeFile(
          profilePath,
          `${originalProfile}\n# >>> moorage-next-builds >>>\nexport PATH="/stale:$PATH"\n# <<< moorage-next-builds <<<\n`,
        );
        await NodeFSP.writeFile(fixture.systemctlLog, "");

        // Re-run on same version: repairs shim & deduplicates block without restarting either unit.
        const repair = await fixture.runInstaller();
        expect(repair.code, repair.output).toBe(0);
        expect(await NodeFSP.readlink(NodePath.join(fixture.buildsBin, "cargo"))).toBe(
          "../t3-build-shim",
        );
        const repairedProfile = await NodeFSP.readFile(profilePath, "utf8");
        expect(countOccurrences(repairedProfile, "# >>> moorage-next-builds >>>")).toBe(1);
        expect(repairedProfile).not.toContain("/stale");
        const repairSystemctl = await NodeFSP.readFile(fixture.systemctlLog, "utf8");
        expect(repairSystemctl).not.toContain("restart moorage-next-builds.service");
        expect(repairSystemctl).not.toContain("restart moorage-next.service");

        // Upgrade while a build is active: stages new copy atomically, does NOT restart builds service.
        await fixture.seedVersion("0.1.17-nightly.20261218.20");
        fixture.setLatestVersion("0.1.17-nightly.20261218.20");
        await NodeFSP.writeFile(
          fixture.queueStatusFile,
          "mode: running\ndrainRemaining: 0\nrunning: 1\nwaiting: 0\n",
        );
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const beforeInode = (await NodeFSP.stat(NodePath.join(fixture.buildsRuntime, "t3"))).ino;

        const busyUpgrade = await fixture.runInstaller();
        expect(busyUpgrade.code, busyUpgrade.output).toBe(0);
        expect(busyUpgrade.output).toContain("has active or waiting builds; left running");
        expect((await NodeFSP.stat(NodePath.join(fixture.buildsRuntime, "t3"))).ino).not.toBe(
          beforeInode,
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

        // Upgrade while idle: DOES restart moorage-next-builds.service.
        await fixture.seedVersion("0.1.17-nightly.20261218.30");
        fixture.setLatestVersion("0.1.17-nightly.20261218.30");
        await NodeFSP.writeFile(
          fixture.queueStatusFile,
          "mode: running\ndrainRemaining: 0\nrunning: 0\nwaiting: 0\n",
        );
        await NodeFSP.writeFile(fixture.systemctlLog, "");

        const idleUpgrade = await fixture.runInstaller();
        expect(idleUpgrade.code, idleUpgrade.output).toBe(0);
        expect(await NodeFSP.readFile(fixture.systemctlLog, "utf8")).toContain(
          "--user restart moorage-next-builds.service",
        );

        // Uninstall builds: removes unit, drop-in, shims, and PATH blocks, keeping user profile lines.
        await NodeFSP.writeFile(fixture.systemctlLog, "");
        const uninstall = await fixture.runInstaller(["--uninstall-builds"]);
        expect(uninstall.code, uninstall.output).toBe(0);
        expect(await NodeFSP.readFile(fixture.systemctlLog, "utf8")).toContain(
          "--user disable --now moorage-next-builds.service",
        );
        await expect(
          NodeFSP.access(NodePath.join(fixture.unitDir, "moorage-next-builds.service")),
        ).rejects.toThrow();
        await expect(
          NodeFSP.access(
            NodePath.join(fixture.unitDir, "moorage-next.service.d", "20-moorage-builds.conf"),
          ),
        ).rejects.toThrow();
        await expect(NodeFSP.access(fixture.buildsRuntime)).rejects.toThrow();

        for (const file of [".profile", ".bashrc", ".zshrc", ".zprofile"]) {
          const text = await NodeFSP.readFile(NodePath.join(fixture.fakeHome, file), "utf8");
          expect(text).not.toContain("# >>> moorage-next-builds >>>");
        }
        expect(await NodeFSP.readFile(profilePath, "utf8")).toContain("# existing profile");
        expect(
          await NodeFSP.readFile(NodePath.join(fixture.fakeHome, ".bashrc"), "utf8"),
        ).toContain("# existing bashrc");

        const postUninstallCargo = NodeChildProcess.spawnSync(
          "bash",
          ["-lc", "command -v dotnet"],
          {
            encoding: "utf8",
            env: { HOME: fixture.fakeHome, PATH: "/usr/bin:/bin" },
          },
        );
        expect(postUninstallCargo.stdout.trim()).toBe(
          NodePath.join(fixture.realToolsBin, "dotnet"),
        );
      } finally {
        await fixture.close();
      }
    });
  },
);
