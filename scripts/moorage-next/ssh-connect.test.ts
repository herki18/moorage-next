// oxlint-disable effecttsgo/node-builtin-import -- Runs the desktop app's SSH scripts, as its build makes them, against a fake computer.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { NO_RELEASE_VERSION } from "@t3tools/shared/productName";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { Rolldown } from "vite-plus/pack";

import { moorageNextIdentityPlugin, SSH_IDENTITY_FILES } from "../lib/moorage-next-identity.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const target = { alias: "other", hostname: "other", username: null, port: null };
const RELEASE = "0.1.19-nightly.20261228.131";
const OLDER = "0.1.19-nightly.20261228.9";

// The app's own Effect is inside its bundle, so the calls below use that one.
const ENTRY = `
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SshAuth from "@t3tools/ssh/auth";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Layer from "effect/Layer";
const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  SshAuth.SshPasswordPrompt.disabledLayer,
  SshTunnel.SshEnvironmentManager.layer(),
);
const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.scoped));
export const launch = (target, runner) =>
  run(SshTunnel.launchOrReuseRemoteServer(target, undefined, runner));
export const pair = (target, runner) =>
  run(SshTunnel.issueRemotePairingToken(target, undefined, runner));
export const disconnect = (target) =>
  run(SshTunnel.SshEnvironmentManager.use((manager) => manager.disconnectEnvironment(target)));
`;

interface DesktopSsh {
  readonly launch: (
    to: typeof target,
    runner: { readonly archiveVersion: string; readonly releaseBaseUrl: string },
  ) => Promise<{ readonly remotePort: number; readonly remoteServerKind: string | null }>;
  readonly pair: (
    to: typeof target,
    runner: { readonly archiveVersion: string; readonly releaseBaseUrl: string },
  ) => Promise<{ readonly credential: string }>;
  readonly disconnect: (to: typeof target) => Promise<void>;
}

// What a release's `t3` does for the scripts. Its credential says which data it opened.
const FAKE_T3 = `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const [version, ...args] = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
fs.appendFileSync(process.env.HOME + "/data-folders", process.env.T3CODE_HOME + "\\n");
const probe = (port) =>
  new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port }, (response) => resolve(response.resume().statusCode === 200))
      .once("error", () => resolve(false));
  });
const listen = (port, then) => {
  const server = http.createServer((_request, response) => response.end("ok"));
  server.listen(port, "127.0.0.1", () => then(server));
};
const helpers = {
  "pick-port": () => listen(0, (server) => {
    process.stdout.write(String(server.address().port));
    server.close();
  }),
  "wait-ready": async (port, timeout) => {
    const deadline = Date.now() + Number(timeout);
    while (Date.now() < deadline) {
      if (await probe(Number(port))) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.exitCode = 1;
  },
  "runtime-port": (file) => {
    const { pid, port } = JSON.parse(fs.readFileSync(file, "utf8"));
    process.kill(pid, 0);
    process.stdout.write(pid + " " + port);
  },
  "keep-server": (file, pid) => {
    const runtime = JSON.parse(fs.readFileSync(file, "utf8"));
    const newer = version.localeCompare(runtime.serverVersion, "en", { numeric: true }) > 0;
    if (String(runtime.pid) !== pid || newer) process.exitCode = 1;
  },
  "update-remaining": () => {},
};
if (args[0] === "--version") console.log("t3 v" + version);
else if (args[0] === "serve") {
  listen(Number(flag("--port")), (server) => {
    const userdata = path.join(flag("--base-dir"), "userdata");
    fs.mkdirSync(userdata, { recursive: true });
    const { port } = server.address();
    fs.writeFileSync(
      path.join(userdata, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, port, origin: "http://127.0.0.1:" + port, serverVersion: version }),
    );
    console.log("ready");
  });
} else if (args[0] === "auth") console.log(JSON.stringify({ credential: version + " on " + flag("--base-dir") }));
else if (helpers[args[1]]) helpers[args[1]](...args.slice(2));
else process.exitCode = 1;
`;

const listFiles = (dir: string) =>
  NodeFS.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = NodePath.join(entry.parentPath, entry.name);
      const digest = NodeCrypto.hash("sha256", NodeFS.readFileSync(file));
      return `${file} ${digest} ${NodeFS.statSync(file).mtimeMs}`;
    })
    .sort();

// The scripts are for Linux computers.
describe.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "adding a computer over SSH",
  () => {
    let root: string;
    let app: DesktopSsh;
    let github: NodeHttp.Server;
    let releaseBaseUrl: string;
    const downloads: Array<string> = [];

    const program = (file: string, version: string) => {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      const fakeT3 = NodePath.join(root, "fake-t3.cjs");
      NodeFS.writeFileSync(
        file,
        `#!/bin/sh\nexec '${process.execPath}' '${fakeT3}' '${version}' "$@"\n`,
        { mode: 0o755 },
      );
    };
    const install = (home: string, version: string) => {
      const runtime = NodePath.join(home, "runtime/versions", version);
      program(NodePath.join(runtime, "t3"), version);
      NodeFS.writeFileSync(NodePath.join(runtime, ".install-complete"), version);
    };

    beforeAll(async () => {
      root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "moorage-ssh-"));
      NodeFS.writeFileSync(NodePath.join(root, "fake-t3.cjs"), FAKE_T3);
      // Beside the app's main.ts, so its imports are found as the app's are.
      const entry = NodePath.join(repoRoot, "apps/desktop/src/ssh-connect.entry.js");
      const bundle = await Rolldown.rolldown({
        input: entry,
        platform: "node",
        plugins: [
          {
            name: "entry",
            resolveId: (id) => (id === entry ? entry : undefined),
            load: (id) => (id === entry ? ENTRY : undefined),
          },
          moorageNextIdentityPlugin({ required: SSH_IDENTITY_FILES }),
        ],
      });
      const file = NodePath.join(root, "app.mjs");
      await bundle.write({ file, format: "esm", codeSplitting: false });
      await bundle.close();
      app = await import(NodeURL.pathToFileURL(file).href);

      const releases = NodePath.join(root, "releases", `v${RELEASE}`);
      const name = `t3-${RELEASE}-linux-x64`;
      program(NodePath.join(root, name, "t3"), RELEASE);
      NodeFS.mkdirSync(releases, { recursive: true });
      const archive = NodePath.join(releases, `${name}.tar.gz`);
      NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", root, name]);
      const digest = NodeCrypto.hash("sha256", NodeFS.readFileSync(archive));
      NodeFS.writeFileSync(NodePath.join(releases, "SHA256SUMS"), `${digest}  ${name}.tar.gz\n`);
      github = NodeHttp.createServer((request, response) => {
        // Also stands in for T3 Code's running server, which answers its page.
        if (request.url === "/") return response.end("T3 Code");
        downloads.push(request.url ?? "");
        const asset = NodePath.join(root, "releases", request.url ?? "");
        if (NodeFS.existsSync(asset)) response.end(NodeFS.readFileSync(asset));
        else response.writeHead(404).end();
      });
      await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
      const address = github.address();
      releaseBaseUrl = `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => github.close(resolve));
      NodeFS.rmSync(root, { recursive: true, force: true });
    });

    /** A computer whose `ssh` is a shell here with a home folder of its own, on which T3 Code runs. */
    const setup = (name: string, system = "Linux x86_64") => {
      const home = NodePath.join(root, name);
      const bin = NodePath.join(home, ".local/bin");
      const officialHome = NodePath.join(home, ".t3");
      // Of the same version number as our release, the worst case.
      install(officialHome, RELEASE);
      // Nothing may even ask the commands on PATH: ours starts the desktop app there.
      for (const command of ["t3", "moorage-next"]) {
        NodeFS.mkdirSync(bin, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(bin, command),
          `#!/bin/sh\necho used >>"$HOME/.t3/used"\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      NodeFS.mkdirSync(NodePath.join(officialHome, "userdata"));
      NodeFS.writeFileSync(
        NodePath.join(officialHome, "userdata/statev2.sqlite"),
        "T3 Code's data",
      );
      const address = github.address();
      NodeFS.writeFileSync(
        NodePath.join(officialHome, "userdata/server-runtime.json"),
        JSON.stringify({
          pid: process.pid,
          port: typeof address === "object" ? address?.port : 0,
          serverVersion: RELEASE,
        }),
      );
      const clientBin = NodePath.join(root, `${name}-client`);
      NodeFS.mkdirSync(clientBin);
      NodeFS.writeFileSync(
        NodePath.join(clientBin, "ssh"),
        `#!/bin/sh
case " $* " in *" -G "*) exit 0 ;; esac
while [ "$1" != -- ]; do shift; done
shift 2
exec env -i HOME='${home}' SHELL=/bin/sh PATH='${bin}:/usr/bin:/bin' setsid -w sh -c "$*"
`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        `#!/bin/sh\n[ "$1" = -s ] && set -- ${system}\n[ "$1" = -m ] && set -- ${system} && shift\necho "$1"\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(home, ".profile"),
        `export T3CODE_HOME="$HOME/.t3" XDG_CONFIG_HOME="$HOME/settings"\n`,
      );
      const officialFiles = () => [...listFiles(officialHome), ...listFiles(bin)];
      const before = officialFiles();
      downloads.length = 0;
      vi.stubEnv("PATH", `${clientBin}:${process.env.PATH}`);
      return {
        home,
        bin,
        connect: async (archiveVersion = RELEASE) => {
          const runner = { archiveVersion, releaseBaseUrl };
          const { remoteServerKind } = await app.launch(target, runner);
          const { credential } = await app.pair(target, runner);
          const folders = NodeFS.readFileSync(NodePath.join(home, "data-folders"), "utf8");
          return {
            remoteServerKind,
            opened: credential,
            // Each program's T3CODE_HOME, which the server hands on to its agents.
            dataFolders: [...new Set(folders.trim().split("\n"))],
          };
        },
        runningServer: (serverHome: string) =>
          JSON.parse(
            NodeFS.readFileSync(NodePath.join(serverHome, "userdata/server-runtime.json"), "utf8"),
          ) as { readonly pid: number },
        [Symbol.asyncDispose]: async () => {
          await app.disconnect(target);
          vi.unstubAllEnvs();
          expect(officialFiles()).toEqual(before);
        },
      };
    };

    it("installs our release in our folder and leaves T3 Code's alone", async () => {
      await using computer = setup("fresh");
      // On a disk of its own, and not made yet.
      const ours = NodePath.join(computer.home, ".moorage-next");
      NodeFS.symlinkSync("disk/moorage", ours);
      expect(await computer.connect()).toEqual({
        remoteServerKind: "managed",
        opened: `${RELEASE} on ${ours}`,
        dataFolders: [ours],
      });
      // A newer release must not stop the agents of a server that is at work.
      const { pid } = computer.runningServer(ours);
      downloads.length = 0;
      await computer.connect("0.1.20-nightly.20261229.1");
      expect(computer.runningServer(ours).pid).toBe(pid);
      expect(downloads).toEqual([]);
    });

    it.each([
      {
        name: "runs",
        folder: ".local/share/moorage-next/home",
        kind: "external",
        config: ".config",
      },
      {
        name: "is stopped, in a folder of its own",
        folder: "a disk/moorage",
        kind: "managed",
        config: "settings",
      },
    ])("joins the installed background service that $name", async ({ folder, kind, config }) => {
      await using computer = setup(kind);
      const serviceHome = NodePath.join(computer.home, folder);
      install(serviceHome, OLDER);
      NodeFS.writeFileSync(
        NodePath.join(serviceHome, "runtime/service-state.json"),
        JSON.stringify({ protocol: 4, activeVersion: OLDER }, null, 2),
      );
      const units = NodePath.join(computer.home, config, "systemd/user");
      NodeFS.mkdirSync(units, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(units, "moorage-next.service"),
        `[Service]\nEnvironment=T3CODE_HOME="${serviceHome}"\n`,
      );
      const service = NodeChildProcess.spawn(
        NodePath.join(serviceHome, "runtime/versions", OLDER, "t3"),
        kind === "external" ? ["serve", "--port", "0", "--base-dir", serviceHome] : ["--version"],
        {
          env: { HOME: computer.home, T3CODE_HOME: serviceHome },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      using _stop = { [Symbol.dispose]: () => void service.kill() };
      await new Promise((resolve) => service.stdout.once("data", resolve));

      expect(await computer.connect()).toEqual({
        remoteServerKind: kind,
        opened: `${OLDER} on ${serviceHome}`,
        dataFolders: [serviceHome],
      });
      expect(downloads).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(computer.home, ".moorage-next"))).toBe(false);
      const { pid } = computer.runningServer(serviceHome);
      await app.disconnect(target);
      if (kind === "external") expect(service.exitCode).toBeNull();
      else expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    });

    it("says why it can't install, without T3 Code's pages", async () => {
      await using computer = setup("no-release");
      // What an interrupted removal can leave: marked as installed, without its program.
      const broken = NodePath.join(computer.home, ".moorage-next/runtime/versions", OLDER);
      NodeFS.mkdirSync(broken, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(broken, ".install-complete"), OLDER);
      await expect(computer.connect(NO_RELEASE_VERSION)).rejects.toThrow(
        "found no release for Linux x64 on https://github.com/herki18/moorage-next/releases",
      );
      await expect(computer.connect("0.1.18")).rejects.toThrow(
        `Could not download Moorage Next 0.1.18 from ${releaseBaseUrl}. Check`,
      );
    });

    it("names a computer that has no release", async () => {
      await using computer = setup("mac", "Darwin arm64");
      await expect(computer.connect()).rejects.toThrow(
        "Moorage Next has no release for this computer (Darwin arm64), only for Linux x64.",
      );
    });
  },
);
