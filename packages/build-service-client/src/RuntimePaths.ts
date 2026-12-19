// oxlint-disable effecttsgo/node-builtin-import -- Checking /run/user/<uid> ownership and symlink safety requires Node lstatSync.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
  readonly estimatesPath: string;
  readonly queueStatePath: string;
  readonly controlKeyPath: string;
  readonly logsDir: string;
}

const WINDOWS_NAMED_PIPE_PREFIX = /^\\\\\.\\pipe\\/i;
const WINDOWS_SLASH_PIPE_PREFIX = /^\/\/\.\/pipe\//i;

const normalizeWindowsNamedPipe = (raw: string): string | undefined => {
  const normalized = WINDOWS_SLASH_PIPE_PREFIX.test(raw)
    ? `\\\\.\\pipe\\${raw.slice("//./pipe/".length).replaceAll("/", "\\")}`
    : raw;
  if (!WINDOWS_NAMED_PIPE_PREFIX.test(normalized)) {
    return undefined;
  }
  const suffix = normalized.slice("\\\\.\\pipe\\".length);
  if (suffix.length === 0 || suffix.includes("\0")) {
    return undefined;
  }
  return `\\\\.\\pipe\\${suffix}`;
};

export const isWindowsNamedPipe = (socketPath: string): boolean =>
  normalizeWindowsNamedPipe(socketPath) !== undefined;

const asciiLowerCase = (raw: string): string => raw.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

const normalizeWindowsPathForHash = (raw: string): string => {
  let normalized = asciiLowerCase(raw.replaceAll("/", "\\"));
  while (
    normalized.length > 1 &&
    normalized.endsWith("\\") &&
    !(normalized.length === 3 && normalized[1] === ":")
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
};

/** Deterministic per-state-dir Windows named pipe matching native/build-shim's FNV-1a hash. */
export const windowsBuildPipePath = (stateDir: string): string => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(normalizeWindowsPathForHash(stateDir))) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `\\\\.\\pipe\\moorage-builds-${hash.toString(16).padStart(16, "0")}`;
};

const nonEmptyString = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const nonEmpty = (value: Option.Option<string>): string | undefined =>
  Option.match(value, {
    onNone: () => undefined,
    onSome: nonEmptyString,
  });

const resolvePasswdHomeDir = (): string | undefined => {
  try {
    return nonEmptyString(NodeOS.userInfo().homedir);
  } catch {
    return undefined;
  }
};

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
  readonly platform?: NodeJS.Platform | undefined;
}) {
  const path = yield* Path.Path;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- platform default for shared build-service path helper
  const platform = overrides?.platform ?? process.platform;
  const envStateRoot = nonEmpty(yield* Config.option(Config.String("MOORAGE_BUILD_ROOT")));
  const envSocket = nonEmpty(yield* Config.option(Config.String("MOORAGE_BUILD_SOCKET")));

  if (platform === "win32") {
    const winPath = NodePath.win32;
    const localAppData = nonEmpty(yield* Config.option(Config.String("LOCALAPPDATA")));
    const userProfile =
      nonEmpty(yield* Config.option(Config.String("USERPROFILE"))) ??
      nonEmptyString(NodeOS.homedir()) ??
      resolvePasswdHomeDir();
    const defaultStateDir =
      localAppData !== undefined
        ? winPath.join(localAppData, "moorage-builds")
        : winPath.join(userProfile ?? NodeOS.tmpdir(), "AppData", "Local", "moorage-builds");
    const stateDir = winPath.resolve(overrides?.stateDir ?? envStateRoot ?? defaultStateDir);

    let validEnvSocket: string | undefined;
    if (envSocket !== undefined) {
      const normalized = normalizeWindowsNamedPipe(envSocket);
      if (normalized !== undefined) {
        validEnvSocket = normalized;
      } else {
        yield* Effect.logWarning(
          "Ignoring invalid MOORAGE_BUILD_SOCKET; a Windows named pipe (\\\\.\\pipe\\...) is required.",
        );
      }
    }

    const explicitOverrideSocket =
      overrides?.socketPath !== undefined
        ? (normalizeWindowsNamedPipe(overrides.socketPath) ?? overrides.socketPath)
        : undefined;
    const socketPath = explicitOverrideSocket ?? validEnvSocket ?? windowsBuildPipePath(stateDir);
    const socketDir = isWindowsNamedPipe(socketPath) ? stateDir : winPath.dirname(socketPath);

    return {
      stateDir,
      socketPath,
      socketDir,
      lockPath: winPath.join(stateDir, "service.lock.sqlite"),
      historyPath: winPath.join(stateDir, "history.jsonl"),
      estimatesPath: winPath.join(stateDir, "estimates.json"),
      queueStatePath: winPath.join(stateDir, "queue-state.json"),
      controlKeyPath: winPath.join(stateDir, "control.key"),
      logsDir: winPath.join(stateDir, "logs"),
    } satisfies RuntimePaths;
  }

  const home =
    nonEmpty(yield* Config.option(Config.String("HOME"))) ??
    nonEmptyString(NodeOS.homedir()) ??
    resolvePasswdHomeDir() ??
    NodeOS.tmpdir();

  const defaultStateDir = path.join(home, ".local", "state", "moorage-builds");
  const stateDir = path.resolve(overrides?.stateDir ?? envStateRoot ?? defaultStateDir);

  const uid = overrides?.uid ?? process.getuid?.();
  const runUserBaseDir = overrides?.runUserBaseDir ?? "/run/user";
  const runUserDir = uid !== undefined ? path.join(runUserBaseDir, String(uid)) : undefined;

  const defaultSocketPath =
    runUserDir !== undefined && uid !== undefined && isUsableRunUserDir(runUserDir, uid)
      ? path.join(runUserDir, "moorage-builds", "service.sock")
      : path.join(defaultStateDir, "service.sock");

  let validEnvSocket: string | undefined;
  if (envSocket !== undefined) {
    if (path.isAbsolute(envSocket)) {
      validEnvSocket = path.resolve(envSocket);
    } else {
      yield* Effect.logWarning(
        "Ignoring relative MOORAGE_BUILD_SOCKET; an absolute path is required.",
      );
    }
  }

  const socketPath = path.resolve(overrides?.socketPath ?? validEnvSocket ?? defaultSocketPath);
  const socketDir = path.dirname(socketPath);

  return {
    stateDir,
    socketPath,
    socketDir,
    lockPath: path.join(stateDir, "service.lock.sqlite"),
    historyPath: path.join(stateDir, "history.jsonl"),
    estimatesPath: path.join(stateDir, "estimates.json"),
    queueStatePath: path.join(stateDir, "queue-state.json"),
    controlKeyPath: path.join(stateDir, "control.key"),
    logsDir: path.join(stateDir, "logs"),
  } satisfies RuntimePaths;
});
