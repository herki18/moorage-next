// oxlint-disable effecttsgo/node-builtin-import -- POSIX process-group isolation requires Node child_process with detached: true and process.kill(-pid).
// oxlint-disable effecttsgo/global-timers -- Fallback stream-drain safety timer runs inside a raw child_process event callback outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const DETACHED_PIPE_DRAIN_FALLBACK_MS = 1000;

export class BuildIsolationSpawnError extends Schema.TaggedError<BuildIsolationSpawnError>()(
  "BuildIsolationSpawnError",
  {
    buildId: Schema.Int,
    real: Schema.String,
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to spawn isolated build ${this.buildId} (${this.real}) in ${this.cwd}.`;
  }
}

export interface BuildSpawnInput {
  readonly buildId: number;
  readonly real: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly onOutput: (stream: "o" | "e", data: Uint8Array) => void;
}

export interface IsolatedBuildHandle {
  readonly pid: number | undefined;
  readonly waitExit: Effect.Effect<number>;
  readonly terminate: Effect.Effect<void>;
}

export class BuildIsolation extends Context.Service<
  BuildIsolation,
  {
    readonly spawn: (
      input: BuildSpawnInput,
    ) => Effect.Effect<IsolatedBuildHandle, BuildIsolationSpawnError>;
    readonly cleanupLeftovers: Effect.Effect<void>;
  }
>()("@t3tools/build-service/BuildIsolation") {}

const exitCodeFromSignal = (signal: NodeJS.Signals | null): number => {
  if (signal === null) return 1;
  const numeric = NodeOS.constants.signals[signal];
  return typeof numeric === "number" ? 128 + numeric : 137;
};

const waitStreamEnd = (stream: NodeJS.ReadableStream): Promise<void> =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  });

const spawnProcessGroup = Effect.fn("BuildIsolation.spawn")(function* (input: BuildSpawnInput) {
  return yield* Effect.try({
    try: () => {
      const child = NodeChildProcess.spawn(input.real, [...input.args], {
        cwd: input.cwd,
        env: input.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });

      let terminated = false;
      const terminateSync = () => {
        if (terminated) return;
        terminated = true;
        const pid = child.pid;
        if (pid === undefined) return;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
      };

      const stdout = child.stdout;
      const stderr = child.stderr;
      const stdoutEnded = waitStreamEnd(stdout);
      const stderrEnded = waitStreamEnd(stderr);

      stdout.on("data", (chunk: Buffer) => {
        input.onOutput("o", chunk);
      });
      stderr.on("data", (chunk: Buffer) => {
        input.onOutput("e", chunk);
      });

      const exitPromise = new Promise<number>((resolve) => {
        let settled = false;
        const settle = (code: number) => {
          if (settled) return;
          settled = true;
          resolve(code);
        };

        child.once("error", (error) => {
          terminated = true;
          input.onOutput("e", Buffer.from(`[builds] could not start: ${error.message}\n`, "utf8"));
          settle(127);
        });

        child.once("exit", (code, signal) => {
          const exitCode = code ?? exitCodeFromSignal(signal);
          // Stop any remaining process in the group so pipe writers close while buffered bytes drain.
          terminateSync();
          let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
          const drain = Promise.all([stdoutEnded, stderrEnded]).then(() => {
            if (fallbackTimer !== undefined) {
              clearTimeout(fallbackTimer);
              fallbackTimer = undefined;
            }
          });
          const fallback = new Promise<void>((resolveFallback) => {
            fallbackTimer = setTimeout(() => {
              stdout.destroy();
              stderr.destroy();
              resolveFallback();
            }, DETACHED_PIPE_DRAIN_FALLBACK_MS);
            fallbackTimer.unref();
          });
          void Promise.race([drain, fallback]).then(() => settle(exitCode));
        });
      });

      return {
        pid: child.pid,
        waitExit: Effect.promise(() => exitPromise),
        terminate: Effect.sync(terminateSync),
      } satisfies IsolatedBuildHandle;
    },
    catch: (cause) =>
      new BuildIsolationSpawnError({
        buildId: input.buildId,
        real: input.real,
        cwd: input.cwd,
        cause,
      }),
  });
});

export const layerProcessGroup = Layer.succeed(
  BuildIsolation,
  BuildIsolation.of({
    spawn: spawnProcessGroup,
    cleanupLeftovers: Effect.void,
  }),
);
