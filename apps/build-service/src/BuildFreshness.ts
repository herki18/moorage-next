// oxlint-disable effecttsgo/node-builtin-import -- Keyed hashes need Node's HMAC, and the lock file is read inside a synchronous output callback.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { BuildRunRequest } from "@t3tools/build-service-client/protocol";
import { pathContains, runGitCommand } from "./BuildEnv.ts";

// A stand-in gives up and builds directly after 10 s without an answer, and this runs before one.
const FINGERPRINT_TIMEOUT = Duration.seconds(4);

// Names that differ between two shells, terminals or agent sessions without changing what is built.
const VOLATILE_NAMES = new Set([
  ..."_ PWD OLDPWD SHLVL COLUMNS LINES".split(" "),
  // Which terminal it is.
  ..."GPG_TTY SSH_TTY SSH_CLIENT SSH_CONNECTION SSH_AUTH_SOCK WINDOW WINDOWID STY TMUX TMUX_PANE".split(
    " ",
  ),
  ..."GNOME_TERMINAL_SCREEN GNOME_TERMINAL_SERVICE KITTY_PID KITTY_WINDOW_ID ALACRITTY_WINDOW_ID".split(
    " ",
  ),
  ..."ALACRITTY_SOCKET WEZTERM_PANE KONSOLE_DBUS_SESSION KONSOLE_DBUS_WINDOW TERM_SESSION_ID".split(
    " ",
  ),
  // Which login session or systemd unit it runs in.
  ..."DESKTOP_STARTUP_ID XDG_ACTIVATION_TOKEN XDG_SESSION_ID INVOCATION_ID JOURNAL_STREAM".split(
    " ",
  ),
  ..."MANAGERPID MANAGERPIDFDID SYSTEMD_EXEC_PID MEMORY_PRESSURE_WATCH MEMORY_PRESSURE_WRITE".split(
    " ",
  ),
]);
// Agent programs describe their own session here: process ids, sockets and tokens.
const VOLATILE_PREFIXES = ["CLAUDE_", "CODEX_", "T3_ACP_MCP_"];

/** One keyed hash per setting: enough to name what changed, never to show a value. */
export type SettingHashes = ReadonlyMap<string, string>;

export const hashSettings = (key: Uint8Array, request: BuildRunRequest): SettingHashes => {
  const hashes = new Map<string, string>();
  const add = (name: string, value: string) => {
    hashes.set(name, NodeCrypto.createHmac("sha256", key).update(value).digest("base64"));
  };
  add(`which ${request.tool}`, request.real);
  add("memory limit", String(request.memoryLimitBytes ?? ""));
  for (const [name, value] of Object.entries(request.env)) {
    if (VOLATILE_NAMES.has(name) || VOLATILE_PREFIXES.some((p) => name.startsWith(p))) continue;
    add(name, value);
  }
  return hashes;
};

export const changedSettings = (a: SettingHashes, b: SettingHashes): ReadonlyArray<string> =>
  [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();

export interface SourceLocation {
  readonly tool: string;
  readonly gitTopLevel: string;
  readonly projectRoot: string;
  /** The project folder and the folders the build writes to. */
  readonly folders: ReadonlyArray<string>;
}

export interface SourceFingerprint {
  readonly source: string;
  /** Kept apart because a build may rewrite it: see `readLockStamp`. */
  readonly lock: string;
}

interface ChangedEntry {
  readonly path: string;
  readonly mode: string;
  readonly kind: "file" | "untracked" | "repository";
}

const parseStatus = (raw: string) => {
  let head = "";
  const entries: Array<ChangedEntry> = [];
  for (const line of raw.split("\0")) {
    if (line.startsWith("# branch.oid ")) {
      head = line.slice("# branch.oid ".length);
    } else if (line.startsWith("? ")) {
      const path = line.slice(2);
      // git lists a repository inside this one as a folder and doesn't look into it.
      entries.push({ path, mode: "", kind: path.endsWith("/") ? "repository" : "untracked" });
    } else if (line.startsWith("1 ") || line.startsWith("u ")) {
      const fields = line.split(" ");
      const pathIndex = line.startsWith("1 ") ? 8 : 10;
      entries.push({
        path: fields.slice(pathIndex).join(" "),
        mode: fields[line.startsWith("1 ") ? 5 : 6] ?? "",
        kind: fields[2]?.startsWith("S") ? "repository" : "file",
      });
    }
  }
  return { head, entries };
};

const lockPath = (location: SourceLocation) => `${location.projectRoot}/Cargo.lock`;

/**
 * cargo rewrites an outdated lock file before it compiles anything. Read again once it compiles,
 * the stamp tells that write from a later `cargo update` by someone else.
 */
export const readLockStamp = (location: SourceLocation): string => {
  if (location.tool !== "cargo") return "";
  try {
    const stat = NodeFS.statSync(lockPath(location));
    return `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
  } catch {
    // A throw here would end the fiber that starts the build and leave its place in the queue taken.
    return "missing";
  }
};

export const makeFingerprintReader = (deps: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
}) => {
  const { fs, path, spawner } = deps;

  const readStamp = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => {
        const modified = Option.match(info.mtime, {
          onNone: () => "",
          onSome: (date) => String(date.getTime()),
        });
        return `${info.size}:${modified}:${Option.getOrElse(info.ino, () => "")}`;
      }),
      Effect.orElseSucceed(() => "missing"),
    );

  const describeRepository = Effect.fn("BuildFreshness.describeRepository")(function* (
    location: SourceLocation,
    root: string,
  ): Effect.fn.Return<string | undefined> {
    // Naming the repository keeps git from climbing to a parent when a nested one is broken.
    const raw = yield* runGitCommand(
      spawner,
      root,
      [
        "--no-optional-locks",
        `--git-dir=${path.join(root, ".git")}`,
        `--work-tree=${root}`,
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "--no-ahead-behind",
        "--no-renames",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ],
      FINGERPRINT_TIMEOUT,
    );
    if (raw === undefined) return undefined;
    const { head, entries } = parseStatus(raw);
    const outputFolders = location.folders.filter(
      (folder) => !pathContains(folder, location.projectRoot),
    );
    const isBuildOutput = (entry: ChangedEntry, absolute: string) =>
      entry.kind === "untracked" &&
      (outputFolders.some((folder) => pathContains(folder, absolute)) ||
        // MSBuild leaves these two folders out of a project's sources itself.
        (location.tool === "dotnet" && /(^|\/)(bin|obj)\//.test(entry.path)));

    const described = yield* Effect.forEach(
      entries,
      (entry) => {
        const absolute = path.resolve(root, entry.path);
        if (
          isBuildOutput(entry, absolute) ||
          (location.tool === "cargo" && absolute === lockPath(location))
        ) {
          return Effect.succeed("");
        }
        return (
          entry.kind === "repository" ? describeRepository(location, absolute) : readStamp(absolute)
        ).pipe(
          Effect.map((stamp) =>
            stamp === undefined ? undefined : `${entry.path}\0${entry.mode}\0${stamp}\n`,
          ),
        );
      },
      { concurrency: 16 },
    );
    return described.includes(undefined) ? undefined : `${head}\n${described.join("")}`;
  });

  /** What the code looks like now, or undefined when git can't say in time. */
  const readFingerprint = Effect.fn("BuildFreshness.readFingerprint")(function* (
    location: SourceLocation,
  ): Effect.fn.Return<SourceFingerprint | undefined> {
    const lock = readLockStamp(location);
    const described = yield* describeRepository(location, location.gitTopLevel);
    if (described === undefined) return undefined;
    return { source: NodeCrypto.createHash("sha256").update(described).digest("base64"), lock };
  });

  return (location: SourceLocation) =>
    readFingerprint(location).pipe(
      Effect.timeoutOption(FINGERPRINT_TIMEOUT),
      Effect.map(Option.getOrUndefined),
    );
};
