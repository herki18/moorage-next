// oxlint-disable effecttsgo/node-builtin-import -- Checking /run/user/<uid> ownership and symlink safety requires Node lstatSync.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

export interface RuntimePaths {
  readonly stateDir: string;
  readonly socketPath: string;
  readonly socketDir: string;
  readonly lockPath: string;
  readonly historyPath: string;
  readonly logsDir: string;
}

const nonEmpty = (value: Option.Option<string>): string | undefined =>
  Option.match(value, {
    onNone: () => undefined,
    onSome: (raw) => {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    },
  });

const isUsableRunUserDir = (dir: string, uid: number): boolean => {
  try {
    const info = NodeFS.lstatSync(dir);
    return !info.isSymbolicLink() && info.isDirectory() && info.uid === uid;
  } catch {
    return false;
  }
};

export const resolveRuntimePaths = Effect.fn("RuntimePaths.resolve")(function* (overrides?: {
  readonly stateDir?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly uid?: number | undefined;
  readonly runUserBaseDir?: string | undefined;
}) {
  const path = yield* Path.Path;
  const envStateRoot = nonEmpty(yield* Config.option(Config.String("MOORAGE_BUILD_ROOT")));
  const envSocket = nonEmpty(yield* Config.option(Config.String("MOORAGE_BUILD_SOCKET")));
  const home = nonEmpty(yield* Config.option(Config.String("HOME"))) ?? NodeOS.homedir();

  const defaultStateDir = path.join(home, ".local", "state", "moorage-builds");
  const stateDir = path.resolve(overrides?.stateDir ?? envStateRoot ?? defaultStateDir);

  const uid = overrides?.uid ?? process.getuid?.();
  const runUserBaseDir = overrides?.runUserBaseDir ?? "/run/user";
  const runUserDir = uid !== undefined ? path.join(runUserBaseDir, String(uid)) : undefined;

  const defaultSocketPath =
    runUserDir !== undefined && uid !== undefined && isUsableRunUserDir(runUserDir, uid)
      ? path.join(runUserDir, "moorage-builds", "service.sock")
      : path.join(defaultStateDir, "service.sock");

  const socketPath = path.resolve(overrides?.socketPath ?? envSocket ?? defaultSocketPath);
  const socketDir = path.dirname(socketPath);

  return {
    stateDir,
    socketPath,
    socketDir,
    lockPath: path.join(stateDir, "service.lock.sqlite"),
    historyPath: path.join(stateDir, "history.jsonl"),
    logsDir: path.join(stateDir, "logs"),
  } satisfies RuntimePaths;
});
