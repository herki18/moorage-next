import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { BuildTool } from "./Protocol.ts";

const OWNER_REQUESTER = "you";
const INSIDE_BUILD_ENV = "MOORAGE_BUILD_INSIDE";

export const extractRequester = (env: Readonly<Record<string, string>>): string => {
  const raw = env.T3CODE_THREAD_ID?.trim();
  return raw && raw.length > 0 ? raw : OWNER_REQUESTER;
};

// Keep caller env intact so queued builds match direct builds; only set the nested-build marker
// and, for dotnet, disable MSBuild node reuse and shared compilation so queued builds never start
// long-lived MSBuild/VBCSCompiler daemons that an IDE build might later share and lose mid-compile.
export const prepareBuildEnv = (
  tool: BuildTool,
  rawEnv: Readonly<Record<string, string>>,
): Record<string, string> => ({
  ...rawEnv,
  [INSIDE_BUILD_ENV]: "1",
  ...(tool === "dotnet"
    ? {
        MSBUILDDISABLENODEREUSE: "1",
        UseSharedCompilation: "false",
        DOTNET_CLI_USE_MSBUILD_SERVER: "0",
      }
    : {}),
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

export const formatBuildCommand = (tool: BuildTool, args: ReadonlyArray<string>): string =>
  args.length === 0 ? tool : `${tool} ${args.join(" ")}`;
