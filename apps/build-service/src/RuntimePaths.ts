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

export const resolveRuntimePaths = Effect.fn("RuntimePaths.resolve")(function* (overrides?: {
  readonly stateDir?: string | undefined;
  readonly socketPath?: string | undefined;
}) {
  const path = yield* Path.Path;
  const envStateRoot = nonEmpty(yield* Config.option(Config.String("MOORAGE_BUILD_ROOT")));
  const envSocket = nonEmpty(yield* Config.option(Config.String("MOORAGE_BUILD_SOCKET")));
  const xdgRuntimeDir = nonEmpty(yield* Config.option(Config.String("XDG_RUNTIME_DIR")));
  const xdgStateHome = nonEmpty(yield* Config.option(Config.String("XDG_STATE_HOME")));
  const home = nonEmpty(yield* Config.option(Config.String("HOME"))) ?? ".";

  const defaultStateDir = xdgStateHome
    ? path.join(xdgStateHome, "moorage-builds")
    : path.join(home, ".local", "state", "moorage-builds");

  const stateDir = path.resolve(overrides?.stateDir ?? envStateRoot ?? defaultStateDir);

  const defaultSocketPath = xdgRuntimeDir
    ? path.join(xdgRuntimeDir, "moorage-builds", "service.sock")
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
