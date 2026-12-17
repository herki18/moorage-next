import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { BuildTool } from "./Protocol.ts";

export const OWNER_REQUESTER = "you";
export const INSIDE_BUILD_ENV = "MOORAGE_BUILD_INSIDE";

const CARGO_TARGET_DIR_KEYS = ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"] as const;

const ALWAYS_STRIPPED_ENV_PREFIXES = [
  "T3CODE_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
  "CLAUDE_",
  "CODEX_",
  "CURSOR_",
  "AWS_",
] as const;

const ALWAYS_STRIPPED_ENV_NAMES = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
]);

const BUILD_TOOL_ENV_PREFIXES = ["CARGO_", "RUST", "DOTNET_", "NUGET_", "MSBUILD"] as const;

const SECRET_KEY_PATTERN =
  /(?:^|_)(?:SECRET|API_KEY|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN)(?:_|$)/i;

export const extractRequester = (env: Readonly<Record<string, string>>): string => {
  const raw = env.T3CODE_THREAD_ID?.trim();
  return raw && raw.length > 0 ? raw : OWNER_REQUESTER;
};

const isSensitiveEnvKey = (key: string): boolean => {
  if (ALWAYS_STRIPPED_ENV_NAMES.has(key)) {
    return true;
  }
  if (ALWAYS_STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return true;
  }
  if (BUILD_TOOL_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  return SECRET_KEY_PATTERN.test(key);
};

export const filterBuildEnv = (env: Readonly<Record<string, string>>): Record<string, string> => {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isSensitiveEnvKey(key)) {
      filtered[key] = value;
    }
  }
  return filtered;
};

const resolvePathWithExistingPrefix = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
) {
  const normalized = path.resolve(targetPath);
  const tail: Array<string> = [];
  let current = normalized;
  while (true) {
    const resolved = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => undefined));
    if (resolved !== undefined) {
      return tail.length === 0 ? resolved : path.join(resolved, ...tail.toReversed());
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return normalized;
    }
    tail.push(path.basename(current));
    current = parent;
  }
});

const findCargoProjectRoot = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  canonicalCwd: string,
) {
  let nearestManifest: string | undefined;
  let workspaceRoot: string | undefined;
  let current = canonicalCwd;

  while (true) {
    const manifestPath = path.join(current, "Cargo.toml");
    const content = yield* fs
      .readFileString(manifestPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (content !== undefined) {
      nearestManifest ??= current;
      if (content.split("\n").some((line) => line.trim().startsWith("[workspace]"))) {
        workspaceRoot = current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return workspaceRoot ?? nearestManifest ?? canonicalCwd;
});

const isWithinDirectory = (path: Path.Path, root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

export const prepareBuildEnv = Effect.fn("BuildEnv.prepare")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly tool: BuildTool;
  readonly canonicalCwd: string;
  readonly rawEnv: Readonly<Record<string, string>>;
}) {
  const { fs, path } = input;
  const env = filterBuildEnv(input.rawEnv);

  if (input.tool === "cargo") {
    const hasCargoTarget = CARGO_TARGET_DIR_KEYS.some((key) => key in env);
    if (hasCargoTarget) {
      const projectRoot = yield* findCargoProjectRoot(fs, path, input.canonicalCwd);
      for (const key of CARGO_TARGET_DIR_KEYS) {
        const value = env[key];
        if (value === undefined) continue;
        const trimmed = value.trim();
        if (trimmed.length === 0) {
          delete env[key];
          continue;
        }
        const absolute = path.isAbsolute(trimmed)
          ? trimmed
          : path.join(input.canonicalCwd, trimmed);
        const resolved = yield* resolvePathWithExistingPrefix(fs, path, absolute);
        if (!isWithinDirectory(path, projectRoot, resolved)) {
          delete env[key];
        }
      }
    }
  }

  env[INSIDE_BUILD_ENV] = "1";
  return env;
});

export const formatBuildCommand = (tool: BuildTool, args: ReadonlyArray<string>): string =>
  args.length === 0 ? tool : `${tool} ${args.join(" ")}`;
