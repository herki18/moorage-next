#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ownWindowsProgram } from "../apps/server/src/moorage/windowsProgram.ts";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export class CliArchiveSmokeError extends Schema.TaggedError<CliArchiveSmokeError>()(
  "CliArchiveSmokeError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `CLI archive smoke test failed while ${this.step}: ${this.detail}`;
  }
}

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runExecutable = Effect.fn("runExecutable")(function* (
  executable: string,
  args: ReadonlyArray<string>,
  cwd: string,
  envOverrides?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, args, {
      cwd,
      // Isolate system Node and inherited launcher context from the archive smoke check.
      env: { PATH: "", HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, ...envOverrides },
      extendEnv: false,
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
});

const smokeLinuxBuildService = Effect.fn("smokeLinuxBuildService")(function* (input: {
  readonly executable: string;
  readonly shimBinary: string;
  readonly contentDir: string;
  readonly scratch: string;
  readonly home: string;
  readonly expectVersion: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const buildVersion = yield* runExecutable(
    input.executable,
    ["build-service", "--version"],
    input.contentDir,
  );
  if (buildVersion.exitCode !== 0 || !buildVersion.stdout.includes(input.expectVersion)) {
    return yield* new CliArchiveSmokeError({
      step: "running build-service --version",
      detail: `exit ${String(buildVersion.exitCode)}\n${buildVersion.stdout}${buildVersion.stderr}`,
    });
  }

  const stateDir = path.join(input.scratch, "build-state");
  const socketPath = path.join(input.scratch, "build-service.sock");
  const serviceEnv = {
    PATH: "",
    HOME: input.home,
    USERPROFILE: input.home,
    TMPDIR: input.scratch,
    TEMP: input.scratch,
  };
  const service = yield* spawner.spawn(
    ChildProcess.make(
      input.executable,
      ["build-service", "--state-dir", stateDir, "--socket", socketPath],
      {
        cwd: input.contentDir,
        env: serviceEnv,
        extendEnv: false,
      },
    ),
  );
  const serviceOutput = yield* Effect.forkScoped(
    Effect.all([collect(service.stdout), collect(service.stderr)]),
  );

  const stopService = Effect.gen(function* () {
    yield* service.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
    yield* service.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
    return yield* Fiber.join(serviceOutput).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.orElseSucceed(() => ["", ""] as const),
    );
  });

  const pollStatus = Effect.gen(function* () {
    while (true) {
      const status = yield* runExecutable(
        input.executable,
        ["build-service", "queue", "status", "--state-dir", stateDir, "--socket", socketPath],
        input.contentDir,
        serviceEnv,
      );
      if (status.exitCode === 0 && status.stdout.includes("mode: running")) {
        return true;
      }
      yield* Effect.sleep(Duration.millis(200));
    }
  });
  const serviceReady = yield* pollStatus.pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => false),
  );
  if (!serviceReady) {
    const [stdout, stderr] = yield* stopService;
    return yield* new CliArchiveSmokeError({
      step: "starting build-service from the extracted archive",
      detail: `queue status did not report mode: running within 15s\n${stdout}${stderr}`,
    });
  }

  const realBinDir = path.join(input.scratch, "smoke-real");
  const shimBinDir = path.join(input.scratch, "smoke-shim");
  yield* fs.makeDirectory(realBinDir, { recursive: true });
  yield* fs.makeDirectory(shimBinDir, { recursive: true });
  const fakeCargo = path.join(realBinDir, "cargo");
  yield* fs.writeFileString(fakeCargo, "#!/bin/sh\nprintf 'smoke-real-cargo:%s\\n' \"$*\"\n");
  yield* fs.chmod(fakeCargo, 0o755);
  const shimCargo = path.join(shimBinDir, "cargo");
  yield* fs.symlink(input.shimBinary, shimCargo);

  const shimRun = yield* runExecutable(shimCargo, ["build", "--smoke-flag"], input.scratch, {
    PATH: `${shimBinDir}:${realBinDir}`,
    HOME: input.home,
    USERPROFILE: input.home,
    TMPDIR: input.scratch,
    TEMP: input.scratch,
    MOORAGE_BUILD_SOCKET: socketPath,
    MOORAGE_BUILD_ROOT: stateDir,
  });
  const history = yield* fs
    .readFileString(path.join(stateDir, "history.jsonl"))
    .pipe(Effect.orElseSucceed(() => ""));
  const [serviceStdout, serviceStderr] = yield* stopService;

  if (shimRun.exitCode !== 0 || !shimRun.stdout.includes("smoke-real-cargo:build --smoke-flag")) {
    return yield* new CliArchiveSmokeError({
      step: "running t3-build-shim against build-service",
      detail: `exit ${String(shimRun.exitCode)}\n${shimRun.stdout}${shimRun.stderr}\nservice:\n${serviceStdout}${serviceStderr}`,
    });
  }
  if (!history.includes("--smoke-flag")) {
    return yield* new CliArchiveSmokeError({
      step: "recording the smoke build in build-service history",
      detail: `history.jsonl did not contain the smoke build:\n${history}\nservice:\n${serviceStdout}${serviceStderr}`,
    });
  }
});

const smokeCliArchive = Effect.fn("smokeCliArchive")(function* (input: {
  readonly archive: string;
  readonly expectVersion: string;
  readonly expectBuildShim: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectory({ prefix: "t3-cli-smoke-" });
  // Windows can briefly retain executable locks; cleanup retries but must not fail a successful smoke check.
  yield* Effect.addFinalizer(() =>
    fs.remove(scratch, { recursive: true }).pipe(
      Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
      Effect.catch((error) =>
        Effect.logWarning(`[cli-smoke] could not remove ${scratch}: ${error.message}`),
      ),
    ),
  );

  // Windows bsdtar reads zip; Git Bash's GNU tar does not.
  const tar = platform === "win32" ? windowsSystemTar() : "tar";
  const extract = yield* spawner
    .spawn(ChildProcess.make(tar, ["-xf", input.archive, "-C", scratch]))
    .pipe(Effect.flatMap((child) => child.exitCode));
  if (Number(extract) !== 0) {
    return yield* new CliArchiveSmokeError({
      step: "extracting the archive",
      detail: `tar exited with ${String(extract)}`,
    });
  }
  const [root] = yield* fs.readDirectory(scratch);
  if (root === undefined) {
    return yield* new CliArchiveSmokeError({
      step: "extracting the archive",
      detail: "the archive was empty",
    });
  }
  const contentDir = path.join(scratch, root);
  const executable = path.join(contentDir, platform === "win32" ? "t3.exe" : "t3");
  const bundledLibatomic = path.join(contentDir, "lib/libatomic.so.1");
  const buildShim = path.join(contentDir, "build-shim/t3-build-shim");
  const checkBuildShim = platform === "linux" && input.expectBuildShim;
  for (const required of [
    executable,
    path.join(contentDir, "client/index.html"),
    path.join(contentDir, "client/.vite/manifest.json"),
    ...(platform === "linux"
      ? [
          bundledLibatomic,
          `${bundledLibatomic}.LICENSE`,
          ...(checkBuildShim ? [buildShim, path.join(contentDir, "turn")] : []),
        ]
      : []),
  ]) {
    if (!(yield* fs.exists(required))) {
      return yield* new CliArchiveSmokeError({
        step: "checking the archive layout",
        detail: `missing ${path.relative(contentDir, required)}`,
      });
    }
  }

  // The runner has libatomic installed; fresh Ubuntu servers do not.
  if (platform === "linux") {
    const ldd = yield* spawner.string(ChildProcess.make("ldd", [executable]));
    // Older glibc prints the path as given, newer prints it resolved; compare both resolved.
    const loaded = /libatomic\.so\.1 => (\/.*) \(0x[0-9a-f]+\)/.exec(ldd)?.[1];
    if (
      loaded === undefined ||
      (yield* fs.realPath(loaded)) !== (yield* fs.realPath(bundledLibatomic))
    ) {
      return yield* new CliArchiveSmokeError({
        step: "checking that t3 loads the bundled libatomic",
        detail: ldd,
      });
    }
  }

  const version = yield* runExecutable(executable, ["--version"], contentDir);
  if (version.exitCode !== 0 || !version.stdout.includes(input.expectVersion)) {
    return yield* new CliArchiveSmokeError({
      step: "running --version",
      detail: `exit ${String(version.exitCode)}\n${version.stdout}${version.stderr}`,
    });
  }

  // On Windows the service runs the same file as moorage-next.exe.
  const program = platform === "win32" ? ownWindowsProgram(executable) : executable;
  const monitor = path.join(
    contentDir,
    "resource-monitor/win32-x64/moorage-next-resource-monitor.exe",
  );
  if (platform === "win32" && (program === executable || !(yield* fs.exists(monitor)))) {
    return yield* new CliArchiveSmokeError({
      step: "naming the programs",
      detail: `the server would run as ${program}, and the monitor ${(yield* fs.exists(monitor)) ? "is there" : "is missing"}`,
    });
  }

  // The service launcher loads outside the embedded CLI; without T3CODE_HOME it exits right away.
  const launcher = yield* runExecutable(program, ["__service-launcher"], contentDir);
  if (launcher.exitCode !== 1 || !launcher.stderr.includes("T3CODE_HOME is required")) {
    return yield* new CliArchiveSmokeError({
      step: "running __service-launcher",
      detail: `exit ${String(launcher.exitCode)}\n${launcher.stdout}${launcher.stderr}`,
    });
  }

  // Built on Linux, and only here started on Windows for the first time.
  const turn = path.join(contentDir, "turn.exe");
  if (platform === "win32" && (yield* fs.exists(turn))) {
    const inLine = yield* runExecutable(turn, ["check", "--", executable, "--version"], contentDir);
    if (inLine.exitCode !== 0 || !inLine.stdout.includes(input.expectVersion)) {
      return yield* new CliArchiveSmokeError({
        step: "running a command with turn",
        detail: `exit ${String(inLine.exitCode)}\n${inLine.stdout}${inLine.stderr}`,
      });
    }
  }

  const net = yield* NetService.NetService;
  const port = yield* net.findAvailablePort(47700);
  const home = path.join(scratch, "home");
  if (checkBuildShim) {
    yield* smokeLinuxBuildService({
      executable,
      shimBinary: buildShim,
      contentDir,
      scratch,
      home,
      expectVersion: input.expectVersion,
    });
  }
  const server = yield* spawner.spawn(
    ChildProcess.make(
      program,
      ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
      {
        cwd: contentDir,
        env: {
          PATH: "",
          HOME: home,
          USERPROFILE: home,
          TMPDIR: scratch,
          TEMP: scratch,
          T3CODE_HOME: home,
          // The archive has a release channel built in, so its events would
          // look like a real new install.
          T3CODE_TELEMETRY_ENABLED: "false",
        },
        extendEnv: false,
      },
    ),
  );
  const output = yield* Effect.forkScoped(
    Effect.all([collect(server.stdout), collect(server.stderr)]),
  );
  const httpClient = yield* HttpClient.HttpClient;
  // Probes can hang during server initialization; bound each request as SSH readiness does.
  const probe = httpClient.execute(HttpClientRequest.get(`http://127.0.0.1:${String(port)}/`)).pipe(
    Effect.map((response) => response.status === 200),
    Effect.timeout(Duration.seconds(2)),
    Effect.orElseSucceed(() => false),
  );
  const pollUntilReady = Effect.gen(function* () {
    while (!(yield* probe)) {
      yield* Effect.sleep(Duration.millis(250));
    }
    return true;
  });
  const ready = yield* pollUntilReady.pipe(
    Effect.timeout(Duration.seconds(30)),
    Effect.orElseSucceed(() => false),
  );
  yield* server.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
  yield* server.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
  const [stdout, stderr] = yield* Fiber.join(output).pipe(
    Effect.timeout(Duration.seconds(5)),
    Effect.orElseSucceed(() => ["", ""] as const),
  );
  if (!ready) {
    return yield* new CliArchiveSmokeError({
      step: "serving from the extracted archive",
      detail: `no 200 from / within 30s\n${stdout}${stderr}`,
    });
  }
  yield* Effect.log(
    `[cli-smoke] ${root}: --version, __service-launcher${checkBuildShim ? ", build-service, and t3-build-shim" : ""} passed, and serve answered on ${String(port)}.`,
  );
});

const command = Command.make(
  "smoke-cli-archive",
  {
    archive: Flag.String("archive"),
    expectVersion: Flag.String("expect-version"),
    expectBuildShim: Flag.Boolean("expect-build-shim").pipe(Flag.withDefault(false)),
  },
  (input) => smokeCliArchive(input).pipe(Effect.scoped),
).pipe(Command.withDescription("Extract a CLI archive and run its executable."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Logger.layer([Logger.consolePretty()]),
        NodeServices.layer,
        NetService.layer,
        FetchHttpClient.layer,
      ),
    ),
    NodeRuntime.runMain,
  );
}
