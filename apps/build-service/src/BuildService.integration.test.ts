// oxlint-disable effecttsgo/node-builtin-import -- Real-process integration tests spawn the Rust shim, cargo, dotnet, and raw Unix sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";

import * as BuildEstimateStore from "./BuildEstimateStore.ts";
import * as BuildHistoryStore from "./BuildHistoryStore.ts";
import * as BuildIsolation from "./BuildIsolation.ts";
import * as BuildLogStore from "./BuildLogStore.ts";
import * as BuildQueue from "./BuildQueue.ts";
import {
  readBuildServiceLog,
  readBuildServiceSnapshot,
  sendBuildServiceControl,
  sendBuildServiceStop,
  watchBuildServiceSnapshots,
} from "@t3tools/build-service-client/client";
import { readControlKey } from "@t3tools/build-service-client/control-key";
import type { RuntimePaths } from "@t3tools/build-service-client/paths";
import {
  FRAME_KIND,
  MAX_REQUEST_FRAME_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  encodeFrame,
  makeMultiFrameReader,
  type BuildRunRequest,
  type BuildServiceSnapshot,
} from "@t3tools/build-service-client/protocol";
import * as QueueStateStore from "./QueueStateStore.ts";
import { startSocketServer } from "./SocketServer.ts";
import * as SystemMemory from "./SystemMemory.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const SHIM_MANIFEST = NodePath.join(REPO_ROOT, "native", "build-shim", "Cargo.toml");

const findExecutable = (name: string, fallbacks: ReadonlyArray<string>): string | undefined => {
  const pathDirs = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...fallbacks]) {
    const candidate = NodePath.join(dir, name);
    try {
      const stat = NodeFS.statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) {
        return candidate;
      }
    } catch {
      // Not present in this directory.
    }
  }
  return undefined;
};

const REAL_CARGO = findExecutable("cargo", [
  NodePath.join(process.env.CARGO_HOME ?? NodePath.join(NodeOS.homedir(), ".cargo"), "bin"),
]);
const REAL_DOTNET = findExecutable("dotnet", [
  process.env.DOTNET_ROOT ?? NodePath.join(NodeOS.homedir(), ".dotnet"),
]);
const SYSTEMD_RUN = findExecutable("systemd-run", []);
const SYSTEMCTL = findExecutable("systemctl", []);

let testSliceSeq = 0;

const makeUniqueTestSlice = (label: string): string => {
  testSliceSeq += 1;
  return `t3buildtest_${label}_${process.pid}_${testSliceSeq}.slice`;
};

const stopTestSlice = (slice: string) => {
  if (!SYSTEMCTL) return;
  NodeChildProcess.spawnSync(SYSTEMCTL, ["--user", "kill", "--signal=SIGKILL", slice], {
    stdio: "ignore",
  });
  NodeChildProcess.spawnSync(SYSTEMCTL, ["--user", "stop", slice], { stdio: "ignore" });
  NodeChildProcess.spawnSync(SYSTEMCTL, ["--user", "revert", slice], { stdio: "ignore" });
};

const probeSystemdUserSession = (): boolean => {
  if (!process.env.XDG_RUNTIME_DIR || !SYSTEMD_RUN || !SYSTEMCTL) {
    return false;
  }
  const probeSlice = makeUniqueTestSlice("probe");
  try {
    const res = NodeChildProcess.spawnSync(
      SYSTEMD_RUN,
      [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        "--no-ask-password",
        `--slice=${probeSlice}`,
        "--",
        "true",
      ],
      { stdio: "ignore", timeout: 5_000 },
    );
    return res.status === 0;
  } finally {
    stopTestSlice(probeSlice);
  }
};

const HAS_SYSTEMD_USER_SESSION = probeSystemdUserSession();

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killPidSafely = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Process already exited.
  }
};

interface RunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface RunningCommand {
  readonly child: NodeChildProcess.ChildProcess;
  readonly result: Promise<RunResult>;
  readonly waitForStdout: (needle: string) => Promise<void>;
  readonly waitForStderr: (needle: string) => Promise<void>;
}

const spawnCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
  },
): RunningCommand => {
  const child = NodeChildProcess.spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const stdoutWaiters: Array<{ readonly needle: string; readonly resolve: () => void }> = [];
  const stderrWaiters: Array<{ readonly needle: string; readonly resolve: () => void }> = [];

  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    for (let i = stdoutWaiters.length - 1; i >= 0; i -= 1) {
      if (stdout.includes(stdoutWaiters[i]!.needle)) {
        const [matched] = stdoutWaiters.splice(i, 1);
        matched!.resolve();
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    for (let i = stderrWaiters.length - 1; i >= 0; i -= 1) {
      if (stderr.includes(stderrWaiters[i]!.needle)) {
        const [matched] = stderrWaiters.splice(i, 1);
        matched!.resolve();
      }
    }
  });

  const result = new Promise<RunResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });

  const waitForStdout = (needle: string): Promise<void> => {
    if (stdout.includes(needle)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      stdoutWaiters.push({ needle, resolve });
      void result.then(() => {
        if (stdout.includes(needle)) {
          resolve();
        } else {
          reject(
            new Error(
              `Command exited before stdout contained "${needle}".\nstdout:\n${stdout}\nstderr:\n${stderr}`,
            ),
          );
        }
      });
    });
  };

  const waitForStderr = (needle: string): Promise<void> => {
    if (stderr.includes(needle)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      stderrWaiters.push({ needle, resolve });
      void result.then(() => {
        if (stderr.includes(needle)) {
          resolve();
        } else {
          reject(
            new Error(`Command exited before stderr contained "${needle}".\nstderr:\n${stderr}`),
          );
        }
      });
    });
  };

  return { child, result, waitForStdout, waitForStderr };
};

interface BuildGate {
  readonly port: number;
  readonly waitForArrival: () => Promise<void>;
  readonly release: () => void;
  readonly close: () => Promise<void>;
}

const makeBuildGate = (): Promise<BuildGate> =>
  new Promise((resolve, reject) => {
    let arrivedSocket: NodeNet.Socket | undefined;
    let arrivalResolve: (() => void) | undefined;
    let released = false;

    const server = NodeNet.createServer((socket) => {
      arrivedSocket = socket;
      socket.on("error", () => {});
      if (released) {
        socket.end();
      }
      if (arrivalResolve) {
        arrivalResolve();
        arrivalResolve = undefined;
      }
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind gate TCP server."));
        return;
      }
      resolve({
        port: address.port,
        waitForArrival: () =>
          arrivedSocket
            ? Promise.resolve()
            : new Promise<void>((res) => {
                arrivalResolve = res;
              }),
        release: () => {
          released = true;
          arrivedSocket?.end();
        },
        close: () =>
          new Promise<void>((res) => {
            arrivedSocket?.destroy();
            server.close(() => res());
          }),
      });
    });
  });

const writeCargoProject = (dir: string, name: string, mainRs: string, buildRs?: string) => {
  NodeFS.mkdirSync(NodePath.join(dir, "src"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dir, "Cargo.toml"),
    `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\n\n[workspace]\n`,
  );
  NodeFS.writeFileSync(NodePath.join(dir, "src", "main.rs"), mainRs);
  if (buildRs !== undefined) {
    NodeFS.writeFileSync(NodePath.join(dir, "build.rs"), buildRs);
  }
};

const sendRawFrameAndReadResponse = (
  socketPath: string,
  rawBytes: Buffer,
): Promise<{ readonly kind: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection(socketPath);
    const chunks: Array<Buffer> = [];
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(rawBytes);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.once("end", () => {
      const full = Buffer.concat(chunks);
      if (full.length < 5) {
        reject(new Error(`Expected framed error response, got ${full.length} bytes.`));
        return;
      }
      const kind = full[0]!;
      const len = full.readUInt32LE(1);
      const body = full.subarray(5, 5 + len).toString("utf8");
      resolve({ kind, body });
    });
  });

describe.skipIf(!REAL_CARGO)("BuildService end-to-end integration (requires cargo)", () => {
  let suiteRoot = "";
  let shimBinary = "";
  let binDir = "";
  let baseEnv: Record<string, string> = {};

  beforeAll(() => {
    suiteRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-build-int-"));
    const shimTargetDir = NodePath.join(suiteRoot, "shim-target");

    const buildEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) buildEnv[key] = value;
    }
    delete buildEnv.CARGO_TARGET_DIR;
    delete buildEnv.CARGO_BUILD_TARGET_DIR;
    delete buildEnv.MOORAGE_BUILD_INSIDE;
    delete buildEnv.RUSTC_WRAPPER;

    const build = NodeChildProcess.spawnSync(
      REAL_CARGO!,
      ["build", "--locked", "--manifest-path", SHIM_MANIFEST, "--target-dir", shimTargetDir],
      {
        cwd: REPO_ROOT,
        env: buildEnv,
        encoding: "utf8",
      },
    );
    if (build.status !== 0) {
      throw new Error(`Failed to build native/build-shim:\n${build.stderr}\n${build.stdout}`);
    }

    shimBinary = NodePath.join(shimTargetDir, "debug", "t3-build-shim");
    binDir = NodePath.join(suiteRoot, "bin");
    NodeFS.mkdirSync(binDir, { recursive: true });
    // Install as symlinks so every test also exercises symlink self-exec loop protection.
    NodeFS.symlinkSync(shimBinary, NodePath.join(binDir, "cargo"));
    NodeFS.symlinkSync(shimBinary, NodePath.join(binDir, "dotnet"));

    const cargoBinDir = NodePath.dirname(REAL_CARGO!);
    const dotnetBinDir = REAL_DOTNET ? NodePath.dirname(REAL_DOTNET) : "";
    const pathParts = [binDir, cargoBinDir, dotnetBinDir, process.env.PATH ?? ""].filter(Boolean);

    baseEnv = {
      ...buildEnv,
      PATH: pathParts.join(NodePath.delimiter),
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      DOTNET_NOLOGO: "1",
      DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    };
    delete baseEnv.T3CODE_THREAD_ID;
    delete baseEnv.CARGO_TARGET_DIR;
    delete baseEnv.CARGO_BUILD_TARGET_DIR;
  });

  afterAll(() => {
    if (suiteRoot) {
      NodeFS.rmSync(suiteRoot, { recursive: true, force: true });
    }
  });

  const makeIsolatedServicePaths = (name: string): RuntimePaths => {
    const root = NodePath.join(suiteRoot, name);
    const stateDir = NodePath.join(root, "state");
    const socketDir = NodePath.join(root, "run");
    return {
      stateDir,
      socketDir,
      socketPath: NodePath.join(socketDir, "service.sock"),
      lockPath: NodePath.join(stateDir, "service.lock.sqlite"),
      historyPath: NodePath.join(stateDir, "history.jsonl"),
      estimatesPath: NodePath.join(stateDir, "estimates.json"),
      queueStatePath: NodePath.join(stateDir, "queue-state.json"),
      controlKeyPath: NodePath.join(stateDir, "control.key"),
      logsDir: NodePath.join(stateDir, "logs"),
    };
  };

  const withService = <A, E>(
    paths: RuntimePaths,
    config: BuildQueue.BuildQueueConfig & { readonly slice?: string | undefined },
    run: (
      socketPath: string,
    ) => Effect.Effect<
      A,
      E,
      BuildQueue.BuildQueue | BuildIsolation.BuildIsolation | FileSystem.FileSystem | Path.Path
    >,
  ) => {
    const slice = config.slice ?? makeUniqueTestSlice("svc");
    const isolationLayer = BuildIsolation.layer({ slice });
    const queueLayer = BuildQueue.layer(config).pipe(
      Layer.provideMerge(isolationLayer),
      Layer.provide(BuildLogStore.layerFile({ logsDir: paths.logsDir })),
      Layer.provide(BuildHistoryStore.layerFile({ historyPath: paths.historyPath })),
      Layer.provide(BuildEstimateStore.layerFile({ estimatesPath: paths.estimatesPath })),
      Layer.provide(QueueStateStore.layerFile({ statePath: paths.queueStatePath })),
      Layer.provide(SystemMemory.layerProc),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const running = yield* startSocketServer(paths);
        return yield* run(running.socketPath);
      }),
    ).pipe(Effect.provide(queueLayer), Effect.ensuring(Effect.sync(() => stopTestSlice(slice))));
  };

  it.live("builds directly when no service is running (Req 4)", () =>
    Effect.gen(function* () {
      const proj = NodePath.join(suiteRoot, "direct-proj");
      writeCargoProject(proj, "direct_proj", 'fn main() { println!("direct ok"); }');
      const missingSocket = NodePath.join(suiteRoot, "missing-service.sock");

      const run = yield* Effect.promise(
        () =>
          spawnCommand("cargo", ["build"], {
            cwd: proj,
            env: { ...baseEnv, MOORAGE_BUILD_SOCKET: missingSocket },
          }).result,
      );

      expect(run.code).toBe(0);
      expect(run.stderr).toContain("no build service is running; building directly.");
      expect(NodeFS.existsSync(NodePath.join(proj, "target"))).toBe(true);
    }),
  );

  it.live(
    "queues heavy cargo builds for both agents and owner, skips small/nested commands, handles cargo run, CARGO_TARGET_DIR, and malformed frames (Reqs 1, 2, 3, 6, 7, 8)",
    () => {
      const paths = makeIsolatedServicePaths("core-flow");
      return withService(paths, { maxConcurrent: 1 }, (socketPath) =>
        Effect.gen(function* () {
          const envFor = (extra: Record<string, string> = {}) => ({
            ...baseEnv,
            MOORAGE_BUILD_SOCKET: socketPath,
            ...extra,
          });

          const projA = NodePath.join(suiteRoot, "proj-a");
          const projB = NodePath.join(suiteRoot, "proj-b");
          const projBad = NodePath.join(suiteRoot, "proj-bad");
          const projNested = NodePath.join(suiteRoot, "proj-nested");
          const innerTarget = NodePath.join(suiteRoot, "nested-inner-target");

          const gate = yield* Effect.promise(() => makeBuildGate());
          try {
            writeCargoProject(
              projA,
              "proj_a",
              'fn main() { println!("hi from a"); }',
              `use std::io::Read;
use std::net::TcpStream;
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    if let Ok(port) = std::env::var("TEST_GATE_PORT") {
        let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        let mut buf = Vec::new();
        let _ = s.read_to_end(&mut buf);
    }
    println!("cargo::warning=gate-a-finished");
}`,
            );
            writeCargoProject(
              projB,
              "proj_b",
              'fn main() { let args: Vec<String> = std::env::args().skip(1).collect(); println!("hi from b: {}", args.join(" ")); }',
            );
            writeCargoProject(projBad, "proj_bad", 'fn main() { let _x: u8 = "no"; }');
            writeCargoProject(
              projNested,
              "proj_nested",
              "fn main() {}",
              `fn main() {
    let status = std::process::Command::new("cargo")
        .args(["build", "--manifest-path", "${NodePath.join(projB, "Cargo.toml")}", "--target-dir", "${innerTarget}"])
        .status()
        .unwrap();
    assert!(status.success());
}`,
            );

            // Req 1: Queue agent build (T3CODE_THREAD_ID) and owner build (no T3CODE_THREAD_ID -> "you").
            const cmdA = spawnCommand("cargo", ["build"], {
              cwd: projA,
              env: envFor({
                T3CODE_THREAD_ID: "thread-alpha",
                TEST_GATE_PORT: String(gate.port),
              }),
            });
            yield* Effect.promise(() => gate.waitForArrival());

            const cmdB = spawnCommand("cargo", ["build"], {
              cwd: projB,
              env: envFor(),
            });
            yield* Effect.promise(() => cmdB.waitForStderr("waiting: 1 build is already running."));

            // Req 2: Small commands and --help/-h skip the queue even while A holds the single slot.
            for (const smallArgs of [
              ["--version"],
              ["tree"],
              ["metadata", "--format-version", "1"],
              ["build", "--help"],
              ["build", "-h"],
            ]) {
              const small = yield* Effect.promise(
                () => spawnCommand("cargo", smallArgs, { cwd: projB, env: envFor() }).result,
              );
              expect(small.code).toBe(0);
            }

            // Req 7: Malformed and oversized frames are refused without harming in-flight builds.
            const badKind = yield* Effect.promise(() =>
              sendRawFrameAndReadResponse(socketPath, encodeFrame(FRAME_KIND.STDOUT, "bad")),
            );
            expect(badKind.kind).toBe(FRAME_KIND.ERROR);

            const badJson = yield* Effect.promise(() =>
              sendRawFrameAndReadResponse(
                socketPath,
                encodeFrame(FRAME_KIND.RUN_REQUEST, "{not valid json"),
              ),
            );
            expect(badJson.kind).toBe(FRAME_KIND.ERROR);

            const oversizedHeader = Buffer.alloc(5);
            oversizedHeader[0] = FRAME_KIND.RUN_REQUEST;
            oversizedHeader.writeUInt32LE(MAX_REQUEST_FRAME_BYTES + 1024, 1);
            const oversizedResp = yield* Effect.promise(() =>
              sendRawFrameAndReadResponse(socketPath, oversizedHeader),
            );
            expect(oversizedResp.kind).toBe(FRAME_KIND.ERROR);

            // Socket snapshot read API sees A building (thread-alpha) and B waiting ("you"), and NO small commands.
            const midSnap = yield* readBuildServiceSnapshot(socketPath);
            expect(midSnap.mode).toBe("running");
            expect(midSnap.maxConcurrent).toBe(1);
            expect(midSnap.builds).toHaveLength(2);
            expect(midSnap.builds.map((b) => [b.requester, b.state])).toEqual([
              ["thread-alpha", "building"],
              ["you", "waiting"],
            ]);

            gate.release();
            const [resA, resB] = yield* Effect.promise(() =>
              Promise.all([cmdA.result, cmdB.result]),
            );
            expect(resA.code).toBe(0);
            expect(resA.stderr).toContain("gate-a-finished");
            expect(resB.code).toBe(0);
            expect(resB.stderr).toContain("waiting: 1 build is already running.");
            expect(resB.stderr).toContain("started after waiting");

            // Req 1: Failing build returns real exit code 101 and real compiler error.
            const resBad = yield* Effect.promise(
              () => spawnCommand("cargo", ["build"], { cwd: projBad, env: envFor() }).result,
            );
            expect(resBad.code).toBe(101);
            expect(resBad.stderr).toContain("E0308");

            // Req 2: Nested build inside build.rs skips the queue (no deadlock at maxConcurrent=1).
            const resNested = yield* Effect.promise(
              () => spawnCommand("cargo", ["build"], { cwd: projNested, env: envFor() }).result,
            );
            expect(resNested.code).toBe(0);

            // Req 3: cargo run builds through queue then runs binary in caller's own shell (preserving -- --help).
            const resRun = yield* Effect.promise(
              () =>
                spawnCommand("cargo", ["run", "--", "--help"], { cwd: projB, env: envFor() })
                  .result,
            );
            expect(resRun.code).toBe(0);
            expect(resRun.stdout.trim()).toBe("hi from b: --help");

            // Req 6: Output lands in the folder the caller chose, inside the project or outside it.
            const sharedTarget = NodePath.join(suiteRoot, "shared-everyone");
            const customInsideTarget = NodePath.join(projB, "target-custom");
            NodeFS.rmSync(NodePath.join(projB, "target"), { recursive: true, force: true });

            const resShared = yield* Effect.promise(
              () =>
                spawnCommand("cargo", ["build"], {
                  cwd: projB,
                  env: envFor({ CARGO_TARGET_DIR: sharedTarget }),
                }).result,
            );
            expect(resShared.code).toBe(0);
            expect(NodeFS.existsSync(NodePath.join(sharedTarget, "debug"))).toBe(true);
            expect(NodeFS.existsSync(NodePath.join(projB, "target"))).toBe(false);

            const resInside = yield* Effect.promise(
              () =>
                spawnCommand("cargo", ["build"], {
                  cwd: projB,
                  env: envFor({ CARGO_TARGET_DIR: customInsideTarget }),
                }).result,
            );
            expect(resInside.code).toBe(0);
            expect(NodeFS.existsSync(customInsideTarget)).toBe(true);

            // Req 8: Snapshot records requester, canonical cwd, command, times, state, exitCode.
            const finalSnap = yield* readBuildServiceSnapshot(socketPath);
            const runRecord = finalSnap.builds.find(
              (b) =>
                b.cwd === NodeFS.realpathSync(projB) &&
                b.command === "cargo build" &&
                b.state === "passed",
            );
            expect(runRecord).toBeDefined();
            expect(runRecord?.askedAt).toBeGreaterThan(0);
            expect(runRecord?.startedAt).toBeGreaterThanOrEqual(runRecord!.askedAt);
            expect(runRecord?.endedAt).toBeGreaterThanOrEqual(runRecord!.startedAt!);
            expect(runRecord?.exitCode).toBe(0);

            // Single-instance lock: a second socket server on the same paths fails cleanly.
            const duplicateTag = yield* Effect.scoped(startSocketServer(paths)).pipe(
              Effect.as("started"),
              Effect.catch((error) => Effect.succeed(error._tag)),
            );
            expect(duplicateTag).toBe("BuildServiceAlreadyRunningError");
          } finally {
            yield* Effect.promise(() => gate.close());
          }
        }),
      );
    },
  );

  it.live(
    "runs any command and added programs in the queue without waiting for itself, until they are removed",
    () => {
      const paths = makeIsolatedServicePaths("any-command");
      const install = NodePath.join(suiteRoot, "any-install");
      const tools = NodePath.join(suiteRoot, "any-tools");
      const pathWithInstall = [NodePath.join(install, "bin"), tools, baseEnv.PATH].join(":");
      return withService(paths, { maxConcurrent: 1 }, (socketPath) =>
        Effect.gen(function* () {
          NodeFS.mkdirSync(NodePath.join(install, "bin"), { recursive: true });
          NodeFS.mkdirSync(tools);
          NodeFS.copyFileSync(shimBinary, NodePath.join(install, "t3-build-shim"));
          NodeFS.writeFileSync(
            NodePath.join(tools, "heavytool"),
            '#!/bin/sh\necho "tool $1 inside=$MOORAGE_BUILD_INSIDE"\nexit 7\n',
            { mode: 0o755 },
          );
          const env = {
            ...baseEnv,
            PATH: pathWithInstall,
            MOORAGE_BUILD_ROOT: paths.stateDir,
            MOORAGE_BUILD_SOCKET: socketPath,
          };
          const run = (command: string, args: ReadonlyArray<string>) =>
            Effect.promise(() => spawnCommand(command, [...args], { cwd: tools, env }).result);
          const cli = (...args: ReadonlyArray<string>) =>
            run(NodePath.join(install, "t3-build-shim"), args);

          expect((yield* cli("link")).code).toBe(0);
          // With one place and a locked folder, a nested command that queued again would never start.
          const nested = yield* run("t3-build-service", [
            ..."run --lock --name nested -- sh -c".split(" "),
            "t3-build-service run --lock -- echo inner; echo problem >&2; exit 3",
          ]);
          expect(nested).toMatchObject({ code: 3, stdout: "inner\n", stderr: "problem\n" });

          expect((yield* cli("add", "bash")).code).toBe(2);
          expect((yield* cli("add", "heavytool", "--heavy", "build")).code).toBe(0);
          expect(yield* run("heavytool", ["build"])).toMatchObject({
            code: 7,
            stdout: "tool build inside=1\n",
          });
          expect((yield* run("heavytool", ["serve"])).stdout).toBe("tool serve inside=\n");
          expect((yield* cli("remove", "heavytool")).code).toBe(0);
          expect((yield* run("heavytool", ["build"])).stdout).toBe("tool build inside=\n");

          expect(
            (yield* readBuildServiceSnapshot(socketPath)).builds.map((b) => b.command),
          ).toEqual([
            "nested: sh -c t3-build-service run --lock -- echo inner; echo problem >&2; exit 3",
            "heavytool build",
          ]);
        }),
      );
    },
  );

  it.live("a queued command gets the same input, output and arguments as a direct one", () => {
    const paths = makeIsolatedServicePaths("same-as-direct");
    const env: Record<string, string> = {
      ...baseEnv,
      CLI: shimBinary,
      MOORAGE_BUILD_ROOT: paths.stateDir,
      MOORAGE_BUILD_SOCKET: paths.socketPath,
      T3CODE_THREAD_ID: "agent",
    };
    const folder = NodePath.join(suiteRoot, "same-as-direct-files");
    NodeFS.mkdirSync(folder);
    return withService(paths, {}, (socketPath) =>
      Effect.gen(function* () {
        const shell = (script: string) =>
          Effect.promise(() => spawnCommand("bash", ["-c", script], { cwd: folder, env }).result);

        // Piped input, with its end; what a command leaves is still there for the next one.
        expect((yield* shell('echo hello | "$CLI" run -- wc -c')).stdout.trim()).toBe("6");
        expect(
          (yield* shell(
            'printf "1\\n2\\n3\\n" > list; while read -r n; do "$CLI" run -- echo "got $n"; done < list',
          )).stdout,
        ).toBe("got 1\ngot 2\ngot 3\n");

        // Far more output than fits in any buffer, to a reader that starts late.
        const large = yield* shell(
          'set -o pipefail; "$CLI" run -- head -c 30000000 /dev/zero | (sleep 1; wc -c)',
        );
        expect(large).toMatchObject({ code: 0, stdout: "30000000\n" });

        // A reader that leaves ends the command, as in any pipe.
        const cut = yield* shell('"$CLI" run -- yes | head -1; echo "${PIPESTATUS[0]}"');
        expect(cut.stdout).toBe("y\n141\n");

        // Commands may open their own output again, which only works with a real pipe.
        const reopened = yield* shell(
          `"$CLI" run -- bash -c 'echo out > /dev/stdout; echo hi | tee /dev/stderr; [ -p /dev/stdout ] && echo pipe'`,
        );
        expect(reopened).toMatchObject({ code: 0, stdout: "out\nhi\npipe\n", stderr: "hi\n" });

        const odd = yield* shell(
          'f=$(printf "odd\\377"); echo found > "$f"; "$CLI" run -- cat "$f"',
        );
        expect(odd).toMatchObject({ code: 0, stdout: "found\n" });
        expect(odd.stderr).toContain("running it directly");

        // systemd-run replaces ${name} and $$ in a command unless told not to.
        const literal = ["a ${x} $x $$ %h %% ${PATH}", "$x", "$$"];
        const tools = NodePath.join(folder, "bin");
        NodeFS.mkdirSync(tools);
        for (const name of ["cargo", "dotnet", "heavytool"]) {
          NodeFS.writeFileSync(
            NodePath.join(tools, name),
            '#!/bin/sh\nfor arg; do printf "<%s>" "$arg"; done\n',
            { mode: 0o755 },
          );
        }
        NodeFS.symlinkSync(shimBinary, NodePath.join(folder, "heavytool"));
        NodeFS.writeFileSync(NodePath.join(paths.stateDir, "programs.conf"), "heavytool\n");
        const PATH = [binDir, folder, tools, "/usr/bin", "/bin"].join(":");
        for (const [program, ...args] of [
          [shimBinary, "run", "--", NodePath.join(tools, "heavytool"), "build"],
          ["heavytool", "build"],
          ["cargo", "build"],
          ["dotnet", "build"],
        ] as const) {
          const result = yield* Effect.promise(
            () =>
              spawnCommand(program, [...args, ...literal], { cwd: folder, env: { ...env, PATH } })
                .result,
          );
          expect(result.stdout).toBe(`<build>${literal.map((arg) => `<${arg}>`).join("")}`);
        }

        const { builds } = yield* readBuildServiceSnapshot(socketPath);
        expect(builds.filter((b) => b.state === "building" || b.state === "waiting")).toEqual([]);
        expect(NodeFS.readdirSync(paths.socketDir)).toEqual(["service.sock"]);
      }),
    );
  });

  it.live(
    "rejoins a cut-off command both while building and while waiting, unless the code changed (Req 5)",
    () => {
      const paths = makeIsolatedServicePaths("rejoin-flow");
      return withService(paths, { maxConcurrent: 1, rejoinTimeoutMs: 60_000 }, (socketPath) =>
        Effect.gen(function* () {
          const envFor = (extra: Record<string, string> = {}) => ({
            ...baseEnv,
            MOORAGE_BUILD_SOCKET: socketPath,
            ...extra,
          });

          const projA = NodePath.join(suiteRoot, "rejoin-a");
          const projB = NodePath.join(suiteRoot, "rejoin-b");
          const gate = yield* Effect.promise(() => makeBuildGate());

          try {
            writeCargoProject(
              projA,
              "rejoin_a",
              'fn main() { println!("rejoin a"); }',
              `use std::io::Read;
use std::net::TcpStream;
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    let port = std::env::var("TEST_GATE_PORT").unwrap();
    let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf);
    println!("cargo::warning=live-line-after-rejoin");
}`,
            );
            // target/ isn't ignored and there is no lock file yet, so the build itself changes the folder.
            for (const args of [
              ["init"],
              ["add", "."],
              ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
            ]) {
              expect(NodeChildProcess.spawnSync("git", args, { cwd: projA }).status).toBe(0);
            }
            writeCargoProject(projB, "rejoin_b", 'fn main() { println!("rejoin b"); }');

            // Start Build A and wait until it is actively building in build.rs.
            const firstA = spawnCommand("cargo", ["build"], {
              cwd: projA,
              env: envFor({
                T3CODE_THREAD_ID: "thread-rejoin",
                TEST_GATE_PORT: String(gate.port),
              }),
            });
            yield* Effect.promise(() => gate.waitForArrival());

            // Queue Build B while Build A holds the slot.
            const firstB = spawnCommand("cargo", ["build"], {
              cwd: projB,
              env: envFor({ T3CODE_THREAD_ID: "thread-rejoin" }),
            });
            yield* Effect.promise(() =>
              firstB.waitForStderr("waiting: 1 build is already running."),
            );

            // Cut off BOTH callers (A while building, B while waiting).
            firstA.child.kill("SIGTERM");
            firstB.child.kill("SIGTERM");
            yield* Effect.promise(() => Promise.all([firstA.result, firstB.result]));

            // Re-run A -> joins the running build without spawning a second one.
            const secondA = spawnCommand("cargo", ["build"], {
              cwd: projA,
              env: envFor({
                T3CODE_THREAD_ID: "thread-rejoin",
                TEST_GATE_PORT: String(gate.port),
              }),
            });
            yield* Effect.promise(() => secondA.waitForStderr("joined running build #1."));

            // Re-run B -> rejoins the queued build at its old place.
            const secondB = spawnCommand("cargo", ["build"], {
              cwd: projB,
              env: envFor({ T3CODE_THREAD_ID: "thread-rejoin" }),
            });
            yield* Effect.promise(() =>
              secondB.waitForStderr("back in the queue at your old place"),
            );

            // After an edit, the same command waits for Build A and then builds the new code.
            NodeFS.writeFileSync(
              NodePath.join(projA, "src", "main.rs"),
              'fn main() { println!("rejoin a, edited"); }',
            );
            const editedA = spawnCommand("cargo", ["build"], {
              cwd: projA,
              env: envFor({
                T3CODE_THREAD_ID: "thread-rejoin",
                TEST_GATE_PORT: String(gate.port),
              }),
            });
            yield* Effect.promise(() =>
              editedA.waitForStderr("not a return to build 1: the code changed since it started."),
            );

            // Release Build A's gate; secondA receives earlier output replayed before live output + exit 0, then B runs.
            gate.release();
            const [resA2, resB2, resEdited] = yield* Effect.promise(() =>
              Promise.all([secondA.result, secondB.result, editedA.result]),
            );
            expect(resEdited.code).toBe(0);
            const built = NodeChildProcess.spawnSync(
              NodePath.join(projA, "target", "debug", "rejoin_a"),
              { encoding: "utf8" },
            );
            expect(built.stdout).toBe("rejoin a, edited\n");
            expect(resA2.code).toBe(0);
            const replayedIndex = resA2.stderr.indexOf("Compiling rejoin_a");
            const liveIndex = resA2.stderr.indexOf("live-line-after-rejoin");
            expect(replayedIndex).toBeGreaterThan(-1);
            expect(liveIndex).toBeGreaterThan(replayedIndex);
            expect(resA2.stderr.split("Compiling rejoin_a")).toHaveLength(2);
            expect(resB2.code).toBe(0);

            // 3 builds in history, not 5: A was joined while building, B kept its place while waiting.
            const snap = yield* readBuildServiceSnapshot(socketPath);
            expect(snap.builds.map((b) => [b.id, b.state, b.exitCode])).toEqual([
              [1, "passed", 0],
              [2, "passed", 0],
              [3, "passed", 0],
            ]);
          } finally {
            yield* Effect.promise(() => gate.close());
          }
        }),
      );
    },
  );

  it.live.skipIf(!REAL_DOTNET)(
    "queues dotnet build and dotnet run build phase through the service (requires dotnet; Reqs 1, 3)",
    () => {
      const paths = makeIsolatedServicePaths("dotnet-flow");
      return withService(paths, { maxConcurrent: 1 }, (socketPath) =>
        Effect.gen(function* () {
          const envFor = (extra: Record<string, string> = {}) => ({
            ...baseEnv,
            MOORAGE_BUILD_SOCKET: socketPath,
            ...extra,
          });

          const versionRes = NodeChildProcess.spawnSync(REAL_DOTNET!, ["--version"], {
            encoding: "utf8",
          });
          const major = versionRes.stdout.trim().split(".")[0] ?? "10";
          const tfm = `net${major}.0`;

          const projNet = NodePath.join(suiteRoot, "dotnet-app");
          NodeFS.mkdirSync(projNet, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(projNet, "DotnetApp.csproj"),
            `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>${tfm}</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
</Project>
`,
          );
          NodeFS.writeFileSync(
            NodePath.join(projNet, "Program.cs"),
            'Console.WriteLine("hi from dotnet: " + string.Join(" ", args));\n',
          );

          // Small command skips the queue.
          const helpRes = yield* Effect.promise(
            () =>
              spawnCommand("dotnet", ["build", "--help"], { cwd: projNet, env: envFor() }).result,
          );
          expect(helpRes.code).toBe(0);

          // dotnet build goes through the queue without --disable-build-servers; the service sets
          // MSBUILDDISABLENODEREUSE=1 and UseSharedCompilation=false so no compiler daemon stays behind.
          const buildRes = yield* Effect.promise(
            () =>
              spawnCommand("dotnet", ["build"], {
                cwd: projNet,
                env: envFor({ T3CODE_THREAD_ID: "thread-dotnet" }),
              }).result,
          );
          expect(buildRes.code).toBe(0);

          // dotnet run queues its build phase, then executes the app in caller's own shell.
          const runRes = yield* Effect.promise(
            () =>
              spawnCommand("dotnet", ["run", "--", "--hello-arg"], {
                cwd: projNet,
                env: envFor(),
              }).result,
          );
          expect(runRes.code).toBe(0);
          expect(runRes.stdout.trim()).toBe("hi from dotnet: --hello-arg");

          const snap = yield* readBuildServiceSnapshot(socketPath);
          expect(snap.builds).toHaveLength(2);
          expect(snap.builds.map((b) => [b.tool, b.requester, b.state, b.exitCode])).toEqual([
            ["dotnet", "thread-dotnet", "passed", 0],
            ["dotnet", "you", "passed", 0],
          ]);

          // No leftover processes remain in the build slice after dotnet builds finish.
          const isolation = yield* BuildIsolation.BuildIsolation;
          if (isolation.backend === "systemd-scope" && SYSTEMCTL) {
            const shown = NodeChildProcess.spawnSync(
              SYSTEMCTL,
              ["--user", "show", isolation.slice, "--property=ControlGroup", "--value"],
              { encoding: "utf8" },
            );
            const cg = shown.stdout.trim();
            if (cg.length > 0 && NodeFS.existsSync(NodePath.join("/sys/fs/cgroup", cg))) {
              const events = NodeFS.readFileSync(
                NodePath.join("/sys/fs/cgroup", cg, "cgroup.events"),
                "utf8",
              );
              expect(events).toContain("populated 0");
            }
          }
        }),
      );
    },
  );

  describe.skipIf(!HAS_SYSTEMD_USER_SESSION)(
    "systemd user scope cleanup (requires systemd user session)",
    () => {
      it.live(
        "stops a double-forked detached helper when its build ends, reads scope memory, and leaves an external process running (Reqs 1, 5)",
        () => {
          const paths = makeIsolatedServicePaths("systemd-detached");
          const slice = makeUniqueTestSlice("detached");
          return withService(paths, { maxConcurrent: 1, slice }, (socketPath) =>
            Effect.gen(function* () {
              const isolation = yield* BuildIsolation.BuildIsolation;
              expect(isolation.backend).toBe("systemd-scope");

              // Start a long-lived process outside the build slice (simulating an IDE language server).
              const external = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
              const externalPid = external.pid!;
              expect(isPidAlive(externalPid)).toBe(true);

              const helperPidFile = NodePath.join(suiteRoot, "detached-helper.pid");
              const projDetached = NodePath.join(suiteRoot, "proj-detached");
              writeCargoProject(
                projDetached,
                "proj_detached",
                'fn main() { println!("detached test"); }',
                `use std::process::Command;
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    let pid_file = std::env::var("HELPER_PID_FILE").unwrap();
    let status = Command::new("/bin/sh")
        .args([
            "-c",
            "setsid sleep 60 </dev/null >/dev/null 2>&1 & pid=$!; echo \\"$pid\\" > \\"$1.tmp\\" && mv \\"$1.tmp\\" \\"$1\\"",
            "sh",
            &pid_file,
        ])
        .status()
        .unwrap();
    assert!(status.success());
}`,
              );

              try {
                // Verify the memory-reading seam returns real cgroup bytes while a scope is active.
                const memGate = yield* Effect.promise(() => makeBuildGate());
                try {
                  const memHandle = yield* isolation.spawn({
                    buildId: 999,
                    real: "/bin/sh",
                    cwd: suiteRoot,
                    args: [
                      "-c",
                      `node -e "const n=require('node:net');const s=n.createConnection(${memGate.port},'127.0.0.1');s.on('end',()=>process.exit(0));"`,
                    ],
                    env: { PATH: baseEnv.PATH ?? "/usr/bin:/bin" },
                    onOutput: () => {},
                  });
                  yield* Effect.promise(() => memGate.waitForArrival());
                  const mem = yield* memHandle.readMemory;
                  expect(mem?.currentBytes).toBeGreaterThan(0);
                  memGate.release();
                  expect(yield* memHandle.waitExit).toBe(0);
                } finally {
                  yield* Effect.promise(() => memGate.close());
                }

                const res = yield* Effect.promise(
                  () =>
                    spawnCommand("cargo", ["build"], {
                      cwd: projDetached,
                      env: {
                        ...baseEnv,
                        MOORAGE_BUILD_SOCKET: socketPath,
                        HELPER_PID_FILE: helperPidFile,
                      },
                    }).result,
                );
                expect(res.code).toBe(0);

                const helperPid = Number(NodeFS.readFileSync(helperPidFile, "utf8").trim());
                expect(Number.isInteger(helperPid) && helperPid > 0).toBe(true);
                expect(isPidAlive(helperPid)).toBe(false);
                expect(isPidAlive(externalPid)).toBe(true);
              } finally {
                killPidSafely(externalPid);
              }
            }),
          );
        },
      );

      it.live(
        "ends a build at its caller's memory limit or the shared one, says why, and leaves file cache out of its memory",
        () => {
          const paths = makeIsolatedServicePaths("memory-limits");
          const slice = makeUniqueTestSlice("memory");
          const callerSlice = makeUniqueTestSlice("caller");
          const toolDir = NodePath.join(suiteRoot, "memory-tools");
          NodeFS.mkdirSync(toolDir, { recursive: true });
          const eatMemory = `"${process.execPath}" -e 'const kept = []; for (;;) kept.push(Buffer.alloc(16 * 1024 * 1024, 1));'`;
          NodeFS.writeFileSync(
            NodePath.join(toolDir, "cargo"),
            `#!/bin/sh\nsleep 60 &\n${eatMemory}\necho survived\n`,
            { mode: 0o755 },
          );
          return withService(paths, { maxConcurrent: 1, slice }, (socketPath) =>
            Effect.gen(function* () {
              const res = yield* Effect.promise(
                () =>
                  spawnCommand(
                    SYSTEMD_RUN!,
                    [
                      "--user",
                      "--scope",
                      "--quiet",
                      `--slice=${callerSlice}`,
                      "--property=MemoryMax=256M",
                      NodePath.join(binDir, "cargo"),
                      "build",
                    ],
                    {
                      cwd: toolDir,
                      env: {
                        ...baseEnv,
                        PATH: `${toolDir}:/usr/bin:/bin`,
                        MOORAGE_BUILD_SOCKET: socketPath,
                      },
                    },
                  ).result,
              );
              const reason =
                "stopped: out of memory. The command was started under a limit of 0.3 GB.";
              expect(res.code).toBe(137);
              expect(res.stdout).not.toContain("survived");
              expect(res.stderr).toContain(`[builds] ${reason}`);
              const [stopped] = (yield* readBuildServiceSnapshot(socketPath)).builds;
              expect(stopped).toMatchObject({
                state: "stopped",
                why: reason,
                peakMemoryBytes: 256 * 1024 * 1024,
              });

              const isolation = yield* BuildIsolation.BuildIsolation;
              const spawnShell = (script: string, onOutput: () => void = () => {}) =>
                isolation.spawn({
                  buildId: 900,
                  real: "/bin/sh",
                  cwd: toolDir,
                  args: ["-c", script],
                  env: { PATH: "/usr/bin:/bin" },
                  onOutput,
                });

              yield* isolation.limitTotalMemory(256 * 1024 * 1024);
              const greedy = yield* spawnShell(eatMemory);
              expect(yield* greedy.waitExit).toBe(137);
              expect(yield* greedy.ranOutOfMemory).toBe(true);

              // /var/tmp is on disk; files in a tmpfs /tmp really are held in memory.
              const written = yield* Deferred.make<void>();
              const writer = yield* spawnShell(
                'f=$(mktemp -p /var/tmp); exec 3> "$f"; rm "$f"; head -c 200M /dev/zero >&3; echo written; exec sleep 60',
                () => Deferred.doneUnsafe(written, Effect.void),
              );
              yield* Deferred.await(written);
              const memory = yield* writer.readMemory;
              expect(memory?.currentBytes).toBeLessThan(100 * 1024 * 1024);
              yield* writer.terminate;
              expect(yield* writer.ranOutOfMemory).toBe(false);
            }),
          ).pipe(Effect.ensuring(Effect.sync(() => stopTestSlice(callerSlice))));
        },
      );

      it.live(
        "a restart stops running builds with exit 75 and keeps waiting and new commands in the queue (Req 3)",
        () =>
          Effect.gen(function* () {
            const paths = makeIsolatedServicePaths("systemd-shutdown");
            const slice = makeUniqueTestSlice("shutdown");
            const helperPidFile = NodePath.join(suiteRoot, "shutdown-helper.pid");
            const projRun = NodePath.join(suiteRoot, "proj-shutdown-run");
            const projWait = NodePath.join(suiteRoot, "proj-shutdown-wait");
            const gate = yield* Effect.promise(() => makeBuildGate());

            writeCargoProject(
              projRun,
              "proj_shutdown_run",
              'fn main() { println!("run"); }',
              `use std::io::Read;
use std::net::TcpStream;
use std::process::Command;
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    let pid_file = std::env::var("HELPER_PID_FILE").unwrap();
    let status = Command::new("/bin/sh")
        .args([
            "-c",
            "setsid sleep 60 </dev/null >/dev/null 2>&1 & pid=$!; echo \\"$pid\\" > \\"$1.tmp\\" && mv \\"$1.tmp\\" \\"$1\\"",
            "sh",
            &pid_file,
        ])
        .status()
        .unwrap();
    assert!(status.success());
    let port = std::env::var("TEST_GATE_PORT").unwrap();
    let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf);
}`,
            );
            writeCargoProject(projWait, "proj_shutdown_wait", 'fn main() { println!("wait"); }');

            let cmdRun!: RunningCommand;
            let cmdWait!: RunningCommand;

            try {
              yield* withService(paths, { maxConcurrent: 1, slice }, (socketPath) =>
                Effect.gen(function* () {
                  cmdRun = spawnCommand("cargo", ["build"], {
                    cwd: projRun,
                    env: {
                      ...baseEnv,
                      MOORAGE_BUILD_SOCKET: socketPath,
                      HELPER_PID_FILE: helperPidFile,
                      TEST_GATE_PORT: String(gate.port),
                    },
                  });
                  yield* Effect.promise(() => gate.waitForArrival());

                  cmdWait = spawnCommand("cargo", ["build"], {
                    cwd: projWait,
                    env: {
                      ...baseEnv,
                      MOORAGE_BUILD_SOCKET: socketPath,
                    },
                  });
                  yield* Effect.promise(() =>
                    cmdWait.waitForStderr("waiting: 1 build is already running."),
                  );
                  // Exiting withService closes the server scope cleanly while build 1 is running and build 2 is waiting.
                }),
              );

              const resRun = yield* Effect.promise(() => cmdRun.result);
              expect(resRun.code).toBe(75);
              expect(resRun.stderr).toContain(
                "[builds] the build service closed; run the command again.",
              );

              const helperPid = Number(NodeFS.readFileSync(helperPidFile, "utf8").trim());
              expect(isPidAlive(helperPid)).toBe(false);

              // While no service is there, neither the waiting command nor a new one goes around it.
              const cmdNew = spawnCommand("cargo", ["build"], {
                cwd: projWait,
                env: { ...baseEnv, MOORAGE_BUILD_SOCKET: paths.socketPath },
              });
              yield* Effect.promise(() => cmdNew.waitForStderr("waiting for it."));
              const [resWait, resNew] = yield* withService(paths, { maxConcurrent: 1, slice }, () =>
                Effect.promise(() => Promise.all([cmdWait.result, cmdNew.result])),
              );
              expect([resWait.code, resNew.code]).toEqual([0, 0]);
              expect(resWait.stderr).toContain("this command keeps its place.");
              expect(resWait.stderr + resNew.stderr).not.toContain("directly");

              const historyLines = NodeFS.readFileSync(paths.historyPath, "utf8")
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line) as { id: number; state: string; exitCode: number });
              expect(historyLines.map((line) => [line.id, line.state, line.exitCode])).toEqual([
                [1, "stopped", 75],
                [2, "passed", 0],
                [3, "passed", 0],
              ]);
            } finally {
              yield* Effect.promise(() => gate.close());
            }
          }),
      );

      it.live(
        "tells callers when the service is SIGKILLed and stops leftover scopes on next startup without touching external processes (Reqs 4, 5)",
        () =>
          Effect.gen(function* () {
            const paths = makeIsolatedServicePaths("systemd-sigkill");
            // The real entry point derives its slice from the state dir; the test's dir is unique per run.
            const slice = BuildIsolation.ownedBuildSlice(paths.stateDir);
            const binEntry = NodePath.join(REPO_ROOT, "apps", "build-service", "src", "bin.ts");
            const helperPidFile = NodePath.join(suiteRoot, "sigkill-helper.pid");
            const projCrash = NodePath.join(suiteRoot, "proj-sigkill");
            const gate = yield* Effect.promise(() => makeBuildGate());

            writeCargoProject(
              projCrash,
              "proj_sigkill",
              'fn main() { println!("sigkill"); }',
              `use std::io::Read;
use std::net::TcpStream;
use std::process::Command;
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    let pid_file = std::env::var("HELPER_PID_FILE").unwrap();
    let status = Command::new("/bin/sh")
        .args([
            "-c",
            "setsid sleep 60 </dev/null >/dev/null 2>&1 & pid=$!; echo \\"$pid\\" > \\"$1.tmp\\" && mv \\"$1.tmp\\" \\"$1\\"",
            "sh",
            &pid_file,
        ])
        .status()
        .unwrap();
    assert!(status.success());
    let port = std::env::var("TEST_GATE_PORT").unwrap();
    let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf);
}`,
            );

            // External process started outside the build slice must survive SIGKILL recovery.
            const external = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
            const externalPid = external.pid!;
            let service1: RunningCommand | undefined;
            let service2: RunningCommand | undefined;

            try {
              service1 = spawnCommand(
                process.execPath,
                [binEntry, "--state-dir", paths.stateDir, "--socket", paths.socketPath],
                { cwd: REPO_ROOT, env: baseEnv },
              );
              yield* Effect.promise(() => service1!.waitForStdout("Build service ready:"));

              const cmd = spawnCommand("cargo", ["build"], {
                cwd: projCrash,
                env: {
                  ...baseEnv,
                  MOORAGE_BUILD_SOCKET: paths.socketPath,
                  HELPER_PID_FILE: helperPidFile,
                  TEST_GATE_PORT: String(gate.port),
                },
              });
              yield* Effect.promise(() => gate.waitForArrival());

              const helperPid = Number(NodeFS.readFileSync(helperPidFile, "utf8").trim());
              expect(isPidAlive(helperPid)).toBe(true);

              // Crash the first build service with SIGKILL.
              service1.child.kill("SIGKILL");
              yield* Effect.promise(() => service1!.result);

              const shimResult = yield* Effect.promise(() => cmd.result);
              expect(shimResult.code).toBe(75);
              expect(shimResult.stderr).toContain(
                "[builds] the build service stopped; run the command again.",
              );
              // Orphaned helper is still alive in the systemd slice until the next service starts.
              expect(isPidAlive(helperPid)).toBe(true);

              // Start the next service instance: startup cleanup stops everything left in the slice.
              service2 = spawnCommand(
                process.execPath,
                [binEntry, "--state-dir", paths.stateDir, "--socket", paths.socketPath],
                { cwd: REPO_ROOT, env: baseEnv },
              );
              yield* Effect.promise(() => service2!.waitForStdout("Build service ready:"));

              expect(isPidAlive(helperPid)).toBe(false);
              expect(isPidAlive(externalPid)).toBe(true);

              service2.child.kill("SIGTERM");
              yield* Effect.promise(() => service2!.result);
            } finally {
              killPidSafely(service1?.child.pid);
              killPidSafely(service2?.child.pid);
              killPidSafely(externalPid);
              stopTestSlice(slice);
              yield* Effect.promise(() => gate.close());
            }
          }),
      );

      it.live(
        "measures real build peak memory in a systemd scope, exposes it in snapshot, and records it in history",
        () => {
          const paths = makeIsolatedServicePaths("systemd-memory-peak");
          const slice = makeUniqueTestSlice("mempeak");
          return withService(paths, { maxConcurrent: 2, slice }, (socketPath) =>
            Effect.gen(function* () {
              const isolation = yield* BuildIsolation.BuildIsolation;
              expect(isolation.backend).toBe("systemd-scope");

              const projMem = NodePath.join(suiteRoot, "proj-mem-peak");
              const gate = yield* Effect.promise(() => makeBuildGate());
              writeCargoProject(
                projMem,
                "proj_mem_peak",
                'fn main() { println!("mem peak ok"); }',
                `use std::io::Read;
use std::net::TcpStream;
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    let buf = vec![42u8; 24 * 1024 * 1024];
    std::hint::black_box(&buf);
    let port = std::env::var("TEST_GATE_PORT").unwrap();
    let mut s = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
    let mut tmp = Vec::new();
    let _ = s.read_to_end(&mut tmp);
}`,
              );

              try {
                const cmd = spawnCommand("cargo", ["build"], {
                  cwd: projMem,
                  env: {
                    ...baseEnv,
                    MOORAGE_BUILD_SOCKET: socketPath,
                    TEST_GATE_PORT: String(gate.port),
                  },
                });
                yield* Effect.promise(() => gate.waitForArrival());

                const snapRunning = yield* readBuildServiceSnapshot(socketPath);
                expect(snapRunning.freeForBuildsBytes).toBeGreaterThanOrEqual(0);
                const runningBuild = snapRunning.builds.find((b) => b.id === 1);
                expect(runningBuild?.state).toBe("building");
                expect(runningBuild?.estimateBytes).toBe(BuildEstimateStore.DEFAULT_ESTIMATE_BYTES);
                expect(runningBuild?.currentMemoryBytes).toBeGreaterThan(20 * 1024 * 1024);
                expect(runningBuild?.peakMemoryBytes).toBeGreaterThan(20 * 1024 * 1024);

                gate.release();
                const res = yield* Effect.promise(() => cmd.result);
                expect(res.code).toBe(0);

                const snapDone = yield* readBuildServiceSnapshot(socketPath);
                const doneBuild = snapDone.builds.find((b) => b.id === 1);
                expect(doneBuild?.state).toBe("passed");
                expect(doneBuild?.currentMemoryBytes).toBeUndefined();
                expect(doneBuild?.peakMemoryBytes).toBeGreaterThan(20 * 1024 * 1024);
                expect(doneBuild?.estimateBytes).toBe(BuildEstimateStore.DEFAULT_ESTIMATE_BYTES);

                const historyLines = NodeFS.readFileSync(paths.historyPath, "utf8")
                  .trim()
                  .split("\n")
                  .map(
                    (line) =>
                      JSON.parse(line) as {
                        id: number;
                        estimateBytes?: number;
                        peakMemoryBytes?: number;
                      },
                  );
                expect(historyLines).toHaveLength(1);
                expect(historyLines[0]?.estimateBytes).toBe(
                  BuildEstimateStore.DEFAULT_ESTIMATE_BYTES,
                );
                expect(historyLines[0]?.peakMemoryBytes).toBeGreaterThan(20 * 1024 * 1024);
                // It compiled, so even a first run below the 4 GB guess is worth learning from.
                expect(NodeFS.existsSync(paths.estimatesPath)).toBe(true);
              } finally {
                yield* Effect.promise(() => gate.close());
              }
            }),
          );
        },
      );
    },
  );

  it.live(
    "enforces control key on socket control frames, runs cargo directly without [builds] lines when off, persists across restart, and guards CLI mutations in agent threads",
    () =>
      Effect.gen(function* () {
        const paths = makeIsolatedServicePaths("queue-control");
        const proj = NodePath.join(suiteRoot, "proj-off-mode");
        writeCargoProject(proj, "proj_off_mode", 'fn main() { println!("off ok"); }');
        const binEntry = NodePath.join(REPO_ROOT, "apps", "build-service", "src", "bin.ts");

        yield* withService(paths, { maxConcurrent: 1 }, (socketPath) =>
          Effect.gen(function* () {
            const keyStat = NodeFS.statSync(paths.controlKeyPath);
            expect(keyStat.mode & 0o777).toBe(0o600);
            const controlKey = yield* readControlKey(paths.controlKeyPath);
            expect(controlKey).toMatch(/^[0-9a-f]{64}$/);

            // Missing or wrong key is rejected while snapshot reads remain open.
            const missingKeyRes = yield* Effect.promise(() =>
              sendRawFrameAndReadResponse(
                socketPath,
                encodeFrame(FRAME_KIND.CONTROL_REQUEST, JSON.stringify({ mode: "paused" })),
              ),
            );
            expect(missingKeyRes.kind).toBe(FRAME_KIND.ERROR);
            expect(missingKeyRes.body).toContain("Unauthorized");

            const wrongKeyErr = yield* sendBuildServiceControl({
              socketPath,
              key: "0".repeat(64),
              mode: "paused",
            }).pipe(Effect.flip);
            expect(wrongKeyErr.reason).toBe("unauthorized");

            const snapStillRunning = yield* readBuildServiceSnapshot(socketPath);
            expect(snapStillRunning.mode).toBe("running");

            // Right key switches to off -> real cargo build runs directly with zero [builds] lines.
            const offSnap = yield* sendBuildServiceControl({
              socketPath,
              key: controlKey,
              mode: "off",
            });
            expect(offSnap.mode).toBe("off");

            const offRun = yield* Effect.promise(
              () =>
                spawnCommand("cargo", ["build"], {
                  cwd: proj,
                  env: { ...baseEnv, MOORAGE_BUILD_SOCKET: socketPath },
                }).result,
            );
            expect(offRun.code).toBe(0);
            expect(offRun.stderr).not.toContain("[builds]");

            // CLI refuses mutations inside an agent thread (exit 2, one line) while status still works.
            const agentPause = yield* Effect.promise(
              () =>
                spawnCommand(
                  process.execPath,
                  [
                    binEntry,
                    "queue",
                    "pause",
                    "--state-dir",
                    paths.stateDir,
                    "--socket",
                    socketPath,
                  ],
                  {
                    cwd: REPO_ROOT,
                    env: { ...baseEnv, T3CODE_THREAD_ID: "thread-agent-1" },
                  },
                ).result,
            );
            expect(agentPause.code).toBe(2);
            expect(agentPause.stderr.trim().split("\n")).toHaveLength(1);

            const agentStatus = yield* Effect.promise(
              () =>
                spawnCommand(
                  process.execPath,
                  [
                    binEntry,
                    "queue",
                    "status",
                    "--state-dir",
                    paths.stateDir,
                    "--socket",
                    socketPath,
                  ],
                  {
                    cwd: REPO_ROOT,
                    env: { ...baseEnv, T3CODE_THREAD_ID: "thread-agent-1" },
                  },
                ).result,
            );
            expect(agentStatus.code).toBe(0);
            expect(agentStatus.stdout).toContain("mode: off");

            // Owner CLI can pause with a reason.
            const ownerPause = yield* Effect.promise(
              () =>
                spawnCommand(
                  process.execPath,
                  [
                    binEntry,
                    "queue",
                    "pause",
                    "--reason",
                    "releasing and restarting",
                    "--state-dir",
                    paths.stateDir,
                    "--socket",
                    socketPath,
                  ],
                  { cwd: REPO_ROOT, env: baseEnv },
                ).result,
            );
            expect(ownerPause.code).toBe(0);
            expect(ownerPause.stdout).toContain("mode: paused");
            expect(ownerPause.stdout).toContain("reason: releasing and restarting");
          }),
        );

        // Restarting the service against the same stateDir preserves paused state and reason.
        yield* withService(paths, { maxConcurrent: 1 }, (socketPath) =>
          Effect.gen(function* () {
            const afterRestart = yield* readBuildServiceSnapshot(socketPath);
            expect(afterRestart.mode).toBe("paused");
            expect(afterRestart.reason).toBe("releasing and restarting");
            expect(afterRestart.drainRemaining).toBe(0);
          }),
        );
      }),
  );

  it.live(
    "supports watch snapshots, incremental log reads across restarts, and stopping running/waiting builds",
    () =>
      Effect.gen(function* () {
        const paths = makeIsolatedServicePaths("watch-log-stop");
        const projectDir = NodePath.join(paths.stateDir, "..", "project");
        NodeFS.mkdirSync(projectDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(projectDir, "Cargo.toml"), '[package]\nname = "demo"\n');

        const slowTool = NodePath.join(paths.stateDir, "..", "slow-cargo.sh");
        NodeFS.writeFileSync(slowTool, ["#!/bin/sh", "echo 'line-one'", "sleep 30"].join("\n"), {
          mode: 0o755,
        });

        const openRunConnection = (socketPath: string, request: BuildRunRequest) => {
          let stdout = "";
          let stderr = "";
          let exitCode: number | undefined;
          const done = new Promise<{
            readonly stdout: string;
            readonly stderr: string;
            readonly exitCode: number | undefined;
          }>((resolve, reject) => {
            const socket = NodeNet.createConnection(socketPath);
            const reader = makeMultiFrameReader({
              allowedKinds: new Set<number>([
                FRAME_KIND.ACK,
                FRAME_KIND.STDOUT,
                FRAME_KIND.STDERR,
                FRAME_KIND.EXIT,
                FRAME_KIND.BYPASS,
                FRAME_KIND.ERROR,
              ]),
              maxBytes: MAX_RESPONSE_FRAME_BYTES,
            });
            socket.once("error", reject);
            socket.once("connect", () => {
              socket.write(encodeFrame(FRAME_KIND.RUN_REQUEST, JSON.stringify(request)));
            });
            socket.on("data", (chunk: Buffer) => {
              for (const event of reader.push(chunk)) {
                if (event._tag === "error") {
                  reject(event.error);
                  return;
                }
                const text = Buffer.from(event.frame.payload).toString("utf8");
                if (event.frame.kind === FRAME_KIND.STDOUT) stdout += text;
                else if (event.frame.kind === FRAME_KIND.STDERR) stderr += text;
                else if (event.frame.kind === FRAME_KIND.EXIT) exitCode = Number(text);
              }
            });
            socket.once("close", () => {
              resolve({ stdout, stderr, exitCode });
            });
          });
          return { done };
        };

        let stoppedBuildId = 0;
        let waitingBuildId = 0;

        yield* withService(paths, { maxConcurrent: 1 }, (socketPath) =>
          Effect.scoped(
            Effect.gen(function* () {
              const key = yield* readControlKey(paths.controlKeyPath);
              const watchQueue = yield* Queue.unbounded<BuildServiceSnapshot>();

              const watchFiber = yield* watchBuildServiceSnapshots(socketPath).pipe(
                Stream.runForEach((snap) => Queue.offer(watchQueue, snap)),
                Effect.forkScoped,
              );

              // Initial watch snapshot arrives immediately.
              let latestSnap = yield* Queue.take(watchQueue);
              expect(latestSnap.mode).toBe("running");

              // Start build 1 (running) and build 2 (waiting).
              const caller1 = openRunConnection(socketPath, {
                tool: "cargo",
                real: slowTool,
                cwd: projectDir,
                args: ["build"],
                env: { T3CODE_THREAD_ID: "thread-1" },
              });
              // Two requests sent together can arrive in either order.
              while (!latestSnap.builds.some((b) => b.state === "building")) {
                latestSnap = yield* Queue.take(watchQueue);
              }
              const caller2 = openRunConnection(socketPath, {
                tool: "cargo",
                real: slowTool,
                cwd: projectDir,
                args: ["test"],
                env: { T3CODE_THREAD_ID: "thread-2" },
              });

              // Wait via pushed watch snapshots until build 1 is building with output and build 2 is waiting.
              while (
                !latestSnap.builds.some(
                  (b) => b.state === "building" && (b.logBytes ?? 0) >= "line-one\n".length,
                ) ||
                !latestSnap.builds.some((b) => b.state === "waiting")
              ) {
                latestSnap = yield* Queue.take(watchQueue);
              }

              const running = latestSnap.builds.find((b) => b.state === "building")!;
              const waiting = latestSnap.builds.find((b) => b.state === "waiting")!;
              stoppedBuildId = running.id;
              waitingBuildId = waiting.id;

              // Read live log chunk incrementally.
              const liveChunk = yield* readBuildServiceLog({
                socketPath,
                buildId: running.id,
                offset: 0,
                maxBytes: 4096,
              });
              expect(Buffer.from(liveChunk.dataBase64, "base64").toString("utf8")).toContain(
                "line-one",
              );
              expect(liveChunk.eof).toBe(false);

              // Stop waiting build first: caller gets notice and exit 130.
              yield* sendBuildServiceStop({ socketPath, key, buildId: waiting.id });
              const waitingResult = yield* Effect.promise(() => caller2.done);
              expect(waitingResult.exitCode).toBe(130);
              expect(waitingResult.stderr).toContain("[builds] stopped from the Builds page.");

              // Stop running build: caller gets notice and exit 130.
              yield* sendBuildServiceStop({ socketPath, key, buildId: running.id });
              const runningResult = yield* Effect.promise(() => caller1.done);
              expect(runningResult.exitCode).toBe(130);
              expect(runningResult.stderr).toContain("[builds] stopped from the Builds page.");

              // Read remaining bytes of stopped running build log from previous offset.
              const tailChunk = yield* readBuildServiceLog({
                socketPath,
                buildId: running.id,
                offset: liveChunk.nextOffset,
                maxBytes: 4096,
              });
              expect(Buffer.from(tailChunk.dataBase64, "base64").toString("utf8")).toContain(
                "[builds] stopped from the Builds page.",
              );
              expect(tailChunk.eof).toBe(true);

              yield* Fiber.interrupt(watchFiber);
            }),
          ),
        );

        // After restart, history and logs remain readable.
        yield* withService(paths, { maxConcurrent: 1 }, (socketPath) =>
          Effect.gen(function* () {
            const snap = yield* readBuildServiceSnapshot(socketPath);
            expect(snap.builds.some((b) => b.id === stoppedBuildId && b.state === "stopped")).toBe(
              true,
            );
            expect(snap.builds.some((b) => b.id === waitingBuildId && b.state === "stopped")).toBe(
              true,
            );

            const afterRestartLog = yield* readBuildServiceLog({
              socketPath,
              buildId: stoppedBuildId,
              offset: 0,
              maxBytes: 4096,
            });
            const text = Buffer.from(afterRestartLog.dataBase64, "base64").toString("utf8");
            expect(text).toContain("line-one");
            expect(text).toContain("[builds] stopped from the Builds page.");
            expect(afterRestartLog.eof).toBe(true);
          }),
        );
      }),
  );
});
