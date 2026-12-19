import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { BuildTool } from "@t3tools/build-service-client/protocol";

const OWNER_REQUESTER = "you";
const INSIDE_BUILD_ENV = "MOORAGE_BUILD_INSIDE";
const GIT_TIMEOUT = Duration.seconds(2);

const CARGO_VALUED_GLOBAL_FLAGS = new Set(["-C", "-Z", "--config", "--color", "--explain"]);
const DOTNET_VALUED_GLOBAL_FLAGS = new Set([
  "--additionalprobingpath",
  "--additional-deps",
  "--depsfile",
  "--runtimeconfig",
  "--fx-version",
  "--roll-forward",
  "--arch",
  "-a",
  "--os",
]);

const nonEmptyString = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const getEnvValue = (env: Readonly<Record<string, string>>, key: string): string | undefined => {
  if (key in env) return env[key];
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Windows environment variable names are case-insensitive
  if (process.platform !== "win32") return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
};

export const extractRequester = (env: Readonly<Record<string, string>>): string => {
  const raw = getEnvValue(env, "T3CODE_THREAD_ID")?.trim();
  return raw && raw.length > 0 ? raw : OWNER_REQUESTER;
};

// Keep caller env intact so queued builds match direct builds; only set the nested-build marker
// and, for dotnet, disable MSBuild node reuse and shared compilation so queued builds never start
// long-lived MSBuild/VBCSCompiler daemons that an IDE build might later share and lose mid-compile.
export const prepareBuildEnv = (
  tool: BuildTool,
  rawEnv: Readonly<Record<string, string>>,
): Record<string, string> => {
  const overrides: Record<string, string> = {
    [INSIDE_BUILD_ENV]: "1",
    ...(tool === "dotnet"
      ? {
          MSBUILDDISABLENODEREUSE: "1",
          UseSharedCompilation: "false",
          DOTNET_CLI_USE_MSBUILD_SERVER: "0",
        }
      : {}),
  };
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Windows environment variable names are case-insensitive
  if (process.platform !== "win32") {
    return { ...rawEnv, ...overrides };
  }
  const overrideKeys = new Set(Object.keys(overrides).map((k) => k.toLowerCase()));
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (!overrideKeys.has(k.toLowerCase())) {
      result[k] = v;
    }
  }
  return { ...result, ...overrides };
};

// Helper shared under BuildQueue.submit's span.
export const canonicalizePath = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rawPath: string,
): Effect.fn.Return<string> {
  const resolved = path.resolve(rawPath);
  const missing: Array<string> = [];
  let current = resolved;

  while (true) {
    const real = yield* fs.realPath(current).pipe(Effect.option);
    if (real._tag === "Some") {
      return missing.length === 0 ? real.value : path.join(real.value, ...missing.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missing.push(path.basename(current));
    current = parent;
  }
});

// Helper shared under BuildQueue.submit's span.
const findCargoProjectRoot = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  canonicalCwd: string,
) {
  let nearestManifest: string | undefined;
  let current = canonicalCwd;

  while (true) {
    const manifestPath = path.join(current, "Cargo.toml");
    const content = yield* fs
      .readFileString(manifestPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (content !== undefined) {
      nearestManifest ??= current;
      if (content.split("\n").some((line) => line.trim().startsWith("[workspace]"))) {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return nearestManifest ?? canonicalCwd;
});

const isDotnetSolutionEntry = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower.endsWith(".sln") || lower.endsWith(".slnx");
};

const isDotnetProjectEntry = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower.endsWith(".csproj") || lower.endsWith(".fsproj") || lower.endsWith(".vbproj");
};

// Helper shared under BuildQueue.submit's span.
const findDotnetProjectRoot = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  canonicalCwd: string,
) {
  let nearestProjectDir: string | undefined;
  let current = canonicalCwd;

  while (true) {
    const entries = yield* fs.readDirectory(current).pipe(Effect.orElseSucceed(() => undefined));
    if (entries !== undefined) {
      if (entries.some(isDotnetSolutionEntry)) {
        return current;
      }
      if (nearestProjectDir === undefined && entries.some(isDotnetProjectEntry)) {
        nearestProjectDir = current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return nearestProjectDir ?? canonicalCwd;
});

export const findProjectRoot = Effect.fn("BuildEnv.findProjectRoot")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly tool: BuildTool;
  readonly canonicalCwd: string;
}) {
  if (input.tool === "cargo") {
    return yield* findCargoProjectRoot(input.fs, input.path, input.canonicalCwd);
  }
  return yield* findDotnetProjectRoot(input.fs, input.path, input.canonicalCwd);
});

export const extractSubcommand = (tool: BuildTool, args: ReadonlyArray<string>): string => {
  const valued = tool === "cargo" ? CARGO_VALUED_GLOBAL_FLAGS : DOTNET_VALUED_GLOBAL_FLAGS;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (valued.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("-") || (tool === "cargo" && arg.startsWith("+"))) {
      i += 1;
      continue;
    }
    return arg;
  }
  return "";
};

const parseTomlStringValue = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return undefined;
  const quote = trimmed[0];
  if (quote === "'") {
    const end = trimmed.indexOf("'", 1);
    return end > 0 ? trimmed.slice(1, end) : undefined;
  }
  if (quote === '"') {
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) return undefined;
        out += next === "n" ? "\n" : next === "t" ? "\t" : next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        return out;
      }
      out += ch;
    }
  }
  return undefined;
};

const parseCargoConfigTargetDir = (content: string): string | undefined => {
  let section = "";
  let found: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      if (line.startsWith("[[")) {
        section = "__array__";
      } else {
        const closeIdx = line.indexOf("]");
        if (closeIdx > 0) {
          section = line.slice(1, closeIdx).trim();
        }
      }
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const valRaw = line.slice(eqIdx + 1);
    if (
      (section === "build" && key === "target-dir") ||
      (section === "" && key === "build.target-dir")
    ) {
      const parsed = nonEmptyString(parseTomlStringValue(valRaw));
      if (parsed !== undefined) {
        found = parsed;
      }
    }
  }
  return found;
};

// Helper shared under BuildEnv.resolveBuildFolders's span.
const findCargoConfigTargetDir = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  canonicalCwd: string,
) {
  let current = canonicalCwd;
  while (true) {
    for (const name of ["config.toml", "config"]) {
      const configPath = path.join(current, ".cargo", name);
      const content = yield* fs
        .readFileString(configPath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (content !== undefined) {
        const targetDir = parseCargoConfigTargetDir(content);
        if (targetDir !== undefined) {
          return path.resolve(current, targetDir);
        }
        break;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
});

const extractCargoTargetDirArg = (args: ReadonlyArray<string>): string | undefined => {
  let found: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--target-dir") {
      const next = nonEmptyString(args[i + 1]);
      if (next !== undefined) {
        found = next;
        i += 1;
      }
    } else if (arg.startsWith("--target-dir=")) {
      const value = nonEmptyString(arg.slice("--target-dir=".length));
      if (value !== undefined) {
        found = value;
      }
    }
  }
  return found;
};

const extractDotnetOutputArg = (args: ReadonlyArray<string>): string | undefined => {
  let found: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-o" || arg === "--output") {
      const next = nonEmptyString(args[i + 1]);
      if (next !== undefined) {
        found = next;
        i += 1;
      }
    } else if (arg.startsWith("--output=") || arg.startsWith("--output:")) {
      const value = nonEmptyString(arg.slice("--output=".length));
      if (value !== undefined) {
        found = value;
      }
    } else if (arg.startsWith("-o=") || arg.startsWith("-o:")) {
      const value = nonEmptyString(arg.slice("-o=".length));
      if (value !== undefined) {
        found = value;
      }
    }
  }
  return found;
};

export const resolveBuildFolders = Effect.fn("BuildEnv.resolveBuildFolders")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly tool: BuildTool;
  readonly canonicalCwd: string;
  readonly projectRoot: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}) {
  const canonicalProjectRoot = yield* canonicalizePath(input.fs, input.path, input.projectRoot);
  const folders = new Set<string>([canonicalProjectRoot]);

  if (input.tool === "cargo") {
    const argTarget = extractCargoTargetDirArg(input.args);
    const envTarget =
      nonEmptyString(getEnvValue(input.env, "CARGO_TARGET_DIR")) ??
      nonEmptyString(getEnvValue(input.env, "CARGO_BUILD_TARGET_DIR"));
    let rawTargetDir: string;
    if (argTarget !== undefined) {
      rawTargetDir = input.path.resolve(input.canonicalCwd, argTarget);
    } else if (envTarget !== undefined) {
      rawTargetDir = input.path.resolve(input.canonicalCwd, envTarget);
    } else {
      rawTargetDir =
        (yield* findCargoConfigTargetDir(input.fs, input.path, input.canonicalCwd)) ??
        input.path.join(canonicalProjectRoot, "target");
    }
    folders.add(yield* canonicalizePath(input.fs, input.path, rawTargetDir));
  } else {
    const outputArg = extractDotnetOutputArg(input.args);
    if (outputArg !== undefined) {
      const rawOutput = input.path.resolve(input.canonicalCwd, outputArg);
      folders.add(yield* canonicalizePath(input.fs, input.path, rawOutput));
    }
  }

  return Array.from(folders);
});

const normalizePathForCompare = (raw: string, isWin: boolean): string => {
  if (isWin) {
    let normalized = raw.replaceAll("/", "\\").toLowerCase();
    while (
      normalized.length > 1 &&
      normalized.endsWith("\\") &&
      !(normalized.length === 3 && normalized[1] === ":")
    ) {
      normalized = normalized.slice(0, -1);
    }
    return normalized;
  }
  let normalized = raw;
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
};

const pathContains = (parentRaw: string, childRaw: string, isWin: boolean): boolean => {
  const parent = normalizePathForCompare(parentRaw, isWin);
  const child = normalizePathForCompare(childRaw, isWin);
  if (parent === child) return true;
  if (isWin) {
    if (parent.endsWith("\\")) return child.startsWith(parent);
    return child.startsWith(`${parent}\\`);
  }
  if (parent === "/") return child.startsWith("/");
  return child.startsWith(`${parent}/`);
};

export const folderSetsConflict = (
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- platform default for path separator and case sensitivity rules
  platform: NodeJS.Platform = process.platform,
): boolean => {
  const isWin = platform === "win32";
  return a.some((left) =>
    b.some((right) => pathContains(left, right, isWin) || pathContains(right, left, isWin)),
  );
};

export interface ProjectIdentityInfo {
  readonly projectIdentity: string;
  readonly relativeProjectPath: string;
}

const stripTrailingGitAndSlashes = (value: string): string => {
  const trimmed = value.replace(/[\\/]+$/, "");
  return trimmed.length > 4 && trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
};

const stripUrlCredentials = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
  } catch {
    // SCP-style git URLs (git@host:org/repo.git) are not WHATWG URLs.
  }
  return raw;
};

const normalizeOriginUrl = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  projectRoot: string,
  raw: string,
): Effect.fn.Return<string | undefined> {
  const trimmed = nonEmptyString(raw);
  if (trimmed === undefined) return undefined;
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\")
  ) {
    const canonical = yield* canonicalizePath(fs, path, path.resolve(projectRoot, trimmed));
    return stripTrailingGitAndSlashes(canonical);
  }
  return stripTrailingGitAndSlashes(stripUrlCredentials(trimmed));
});

// Helper shared under BuildEnv.resolveProjectIdentity's span.
const runGitCommand = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.fn.Return<string | undefined> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", [...args], {
          cwd,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          forceKillAfter: Duration.seconds(1),
        }),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [
          Stream.runCollect(handle.stdout).pipe(
            Effect.map((chunks) => Buffer.concat(chunks).toString("utf8")),
            Effect.orElseSucceed(() => ""),
          ),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return exitCode === 0 ? stdout : undefined;
    }),
  ).pipe(
    Effect.timeoutOption(GIT_TIMEOUT),
    Effect.map((opt) => (opt._tag === "Some" ? opt.value : undefined)),
    Effect.orElseSucceed(() => undefined),
  );
});

export const resolveProjectIdentity = Effect.fn("BuildEnv.resolveProjectIdentity")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly canonicalProjectRoot: string;
  }): Effect.fn.Return<ProjectIdentityInfo> {
    const fallback: ProjectIdentityInfo = {
      projectIdentity: `dir:${input.canonicalProjectRoot}`,
      relativeProjectPath: "",
    };

    const exists = yield* input.fs
      .exists(input.canonicalProjectRoot)
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return fallback;
    }

    const revParse = yield* runGitCommand(input.spawner, input.canonicalProjectRoot, [
      "rev-parse",
      "--show-toplevel",
      "--git-common-dir",
    ]);
    if (revParse === undefined) {
      return fallback;
    }

    const lines = revParse
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length < 2) {
      return fallback;
    }

    const topLevel = yield* canonicalizePath(
      input.fs,
      input.path,
      input.path.resolve(input.canonicalProjectRoot, lines[0]!),
    );
    const commonDir = yield* canonicalizePath(
      input.fs,
      input.path,
      input.path.resolve(input.canonicalProjectRoot, lines[1]!),
    );

    const relative = input.path.relative(topLevel, input.canonicalProjectRoot);
    if (relative.startsWith("..") || input.path.isAbsolute(relative)) {
      return fallback;
    }

    const originRaw = yield* runGitCommand(input.spawner, input.canonicalProjectRoot, [
      "config",
      "--get",
      "remote.origin.url",
    ]);
    const originUrl =
      originRaw !== undefined
        ? yield* normalizeOriginUrl(input.fs, input.path, input.canonicalProjectRoot, originRaw)
        : undefined;

    return {
      projectIdentity: originUrl !== undefined ? `origin:${originUrl}` : `git:${commonDir}`,
      relativeProjectPath: relative === "." ? "" : relative,
    };
  },
);

export const formatEstimateKey = (input: {
  readonly tool: BuildTool;
  readonly subcommand: string;
  readonly projectIdentity: string;
  readonly relativeProjectPath: string;
}): string =>
  JSON.stringify([input.tool, input.subcommand, input.projectIdentity, input.relativeProjectPath]);

export const formatBuildCommand = (tool: BuildTool, args: ReadonlyArray<string>): string =>
  args.length === 0 ? tool : `${tool} ${args.join(" ")}`;
