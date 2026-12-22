// oxlint-disable effecttsgo/node-builtin-import -- Effect's spawner copies output through a second stream: closing that leaves the pipe open, so `build | head` would never end.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import type * as NodeStream from "node:stream";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export type OutputStream = "o" | "e";

export interface BuildProcess {
  readonly pid: number;
  readonly exitCode: Effect.Effect<number>;
  readonly isRunning: () => boolean;
  /** The next piece of output, or undefined at its end. */
  readonly read: (stream: OutputStream) => Effect.Effect<Uint8Array | undefined>;
  readonly closeOutput: (stream: OutputStream) => void;
}

const readNext = (source: NodeStream.Readable) =>
  Effect.callback<Uint8Array | undefined>((resume) => {
    const stopListening = () => {
      source.off("readable", attempt);
      source.off("end", attempt);
      source.off("close", attempt);
    };
    const attempt = () => {
      const chunk = source.read() as Buffer | null;
      if (chunk === null && !source.readableEnded && !source.destroyed) return;
      stopListening();
      resume(Effect.succeed(chunk ?? undefined));
    };
    source.on("readable", attempt);
    source.on("end", attempt);
    source.on("close", attempt);
    attempt();
    return Effect.sync(stopListening);
  });

export const spawnBuildProcess = <E>(
  input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  },
  toError: (cause: unknown) => E,
): Effect.Effect<BuildProcess, E> =>
  Effect.callback((resume) => {
    let child: NodeChildProcess.ChildProcessByStdio<null, NodeStream.Readable, NodeStream.Readable>;
    try {
      child = NodeChildProcess.spawn(input.command, [...input.args], {
        cwd: input.cwd,
        env: { ...input.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (cause) {
      resume(Effect.fail(toError(cause)));
      return;
    }
    const exitCode = Deferred.makeUnsafe<number>();
    const sources = { o: child.stdout, e: child.stderr };
    for (const source of Object.values(sources)) {
      // Node resumes these when the process exits. Without a listener that would discard what
      // nobody has read yet.
      source.on("readable", () => {});
      source.on("error", () => {});
    }
    child.on("error", (cause) => resume(Effect.fail(toError(cause))));
    child.once("exit", (code, signal) => {
      const ownCode = code ?? 128 + (NodeOS.constants.signals[signal!] ?? 9);
      Deferred.doneUnsafe(exitCode, Effect.succeed(ownCode));
    });
    child.once("spawn", () => {
      resume(
        Effect.succeed({
          pid: child.pid!,
          exitCode: Deferred.await(exitCode),
          isRunning: () => child.exitCode === null && child.signalCode === null,
          read: (stream) => readNext(sources[stream]),
          closeOutput: (stream) => sources[stream].destroy(),
        }),
      );
    });
  });
