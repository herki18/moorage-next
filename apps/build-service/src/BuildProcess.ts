// oxlint-disable effecttsgo/node-builtin-import -- Effect's spawner copies output through a second stream: closing that leaves the pipe open, so `build | head` would never end.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

const MKFIFO_TIMEOUT_MS = 5_000;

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

interface Pipe {
  readonly source: NodeStream.Readable;
  readonly writeFd: number;
}

const { O_NONBLOCK, O_RDONLY, O_WRONLY } = NodeFS.constants;

const openPipe = (path: string): Pipe => {
  // Without O_NONBLOCK this would wait for a writer. The writer has a reader by then, so it can't
  // wait, and it must come before anything reads: a pipe without a writer is at its end.
  const readFd = NodeFS.openSync(path, O_RDONLY | O_NONBLOCK);
  try {
    const writeFd = NodeFS.openSync(path, O_WRONLY);
    return { source: new NodeNet.Socket({ fd: readFd, readable: true, writable: false }), writeFd };
  } catch (cause) {
    NodeFS.closeSync(readFd);
    throw cause;
  }
};

const closePipe = (pipe: Pipe) => {
  NodeFS.closeSync(pipe.writeFd);
  pipe.source.destroy();
};

/**
 * Real pipes for stdout and stderr, or undefined when this computer can't make them. Node would give
 * the command sockets, and Linux can't open those again as /dev/stderr. The pipes have a name only
 * until both ends are open.
 */
const makePipes = Effect.callback<{ readonly o: Pipe; readonly e: Pipe } | undefined>((resume) => {
  let folder: string;
  try {
    folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "moorage-build-"));
  } catch {
    resume(Effect.undefined);
    return;
  }
  const names = [NodePath.join(folder, "o"), NodePath.join(folder, "e")] as const;
  NodeChildProcess.execFile(
    "mkfifo",
    ["-m", "600", ...names],
    { timeout: MKFIFO_TIMEOUT_MS, killSignal: "SIGKILL" },
    (error) => {
      let o: Pipe | undefined;
      let pipes: { readonly o: Pipe; readonly e: Pipe } | undefined;
      try {
        if (error === null) {
          o = openPipe(names[0]);
          pipes = { o, e: openPipe(names[1]) };
        }
      } catch {
        if (o !== undefined) closePipe(o);
      }
      NodeFS.rmSync(folder, { recursive: true, force: true });
      resume(Effect.succeed(pipes));
    },
  );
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
  Effect.flatMap(makePipes, (pipes) => spawnWith(pipes, input, toError));

const spawnWith = <E>(
  pipes: Effect.Success<typeof makePipes>,
  input: Parameters<typeof spawnBuildProcess>[0],
  toError: (cause: unknown) => E,
): Effect.Effect<BuildProcess, E> =>
  Effect.callback((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(input.command, [...input.args], {
        cwd: input.cwd,
        env: { ...input.env },
        stdio: ["ignore", pipes?.o.writeFd ?? "pipe", pipes?.e.writeFd ?? "pipe"],
        detached: true,
      });
    } catch (cause) {
      if (pipes !== undefined) for (const pipe of [pipes.o, pipes.e]) closePipe(pipe);
      resume(Effect.fail(toError(cause)));
      return;
    }
    if (pipes !== undefined) {
      // Only the command may still write, or its output would never end.
      NodeFS.closeSync(pipes.o.writeFd);
      NodeFS.closeSync(pipes.e.writeFd);
    }
    const exitCode = Deferred.makeUnsafe<number>();
    const sources = {
      o: pipes?.o.source ?? child.stdout!,
      e: pipes?.e.source ?? child.stderr!,
    };
    for (const source of Object.values(sources)) {
      // Node resumes these when the process exits. Without a listener that would discard what
      // nobody has read yet.
      source.on("readable", () => {});
      source.on("error", () => {});
    }
    child.on("error", (cause) => {
      if (child.pid === undefined) for (const source of Object.values(sources)) source.destroy();
      resume(Effect.fail(toError(cause)));
    });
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
