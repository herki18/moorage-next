import type { MoorageResolvedSkill, MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import type { McpProviderSessionMoorageSkills } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as YAML from "yaml";

import * as ServerConfig from "../../config.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { quoteColonPlainScalars } from "../../provider/Drivers/skillFrontmatter.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { normalizeAndValidatePath } from "./bundleValidation.ts";
import * as SkillStore from "./SkillStore.ts";
import { resolveMoorageProjectForWorkspaceRoot } from "./threadProject.ts";

const WORKTREE_EXCLUDE_PATTERN = ".agents/skills/moorage-*";
const WORKTREE_SKILL_PREFIX = "moorage-";
const FRONTMATTER_BLOCK = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;
const DISABLE_MODEL_INVOCATION_LINE = /^disable-model-invocation[ \t]*:.*$/m;
const MAX_SESSION_SNAPSHOTS = 1024;
const CLAUDE_PLUGIN_MANIFEST =
  JSON.stringify(
    {
      name: "moorage",
      version: "1.0.0",
      description: "Moorage managed skills",
    },
    null,
    2,
  ) + "\n";

export class SkillMaterializationError extends Schema.TaggedError<SkillMaterializationError>()(
  "SkillMaterializationError",
  {
    stage: Schema.Literals([
      "resolve",
      "bundle-cache",
      "claude-plugin",
      "pi-skills",
      "worktree-stage",
    ]),
    path: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to materialize Moorage skills during ${this.stage}.`;
  }
}

export interface SkillSessionSnapshotEntry {
  readonly name: string;
  readonly rev: number;
  readonly digest: string;
}

export interface SkillSessionSnapshot {
  readonly projectSlug: string;
  readonly setDigest: string;
  readonly skills: ReadonlyArray<SkillSessionSnapshotEntry>;
  readonly recordedAt: number;
}

export interface PreparedThreadSkills extends McpProviderSessionMoorageSkills {
  readonly bundleDirs: Readonly<Record<string, string>>;
  readonly skippedTrackedSkills: ReadonlyArray<string>;
}

export interface PrepareThreadSkillsInput {
  readonly workspaceRoot: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly sessionId?: string | undefined;
  readonly projectSlug?: string | undefined;
}

export class SkillMaterializer extends Context.Service<
  SkillMaterializer,
  {
    readonly prepareForThread: (
      input: PrepareThreadSkillsInput,
    ) => Effect.Effect<PreparedThreadSkills | null, SkillMaterializationError>;
    readonly getSessionSnapshot: (
      sessionId: string,
    ) => Effect.Effect<SkillSessionSnapshot | undefined>;
    readonly recordSessionSnapshot: (
      sessionId: string,
      snapshot: SkillSessionSnapshot,
    ) => Effect.Effect<void>;
  }
>()("t3/moorage/skills/SkillMaterializer") {}

function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

function frontmatterDisablesModelInvocation(frontmatter: string): boolean {
  let parsed: unknown;
  try {
    parsed = YAML.parse(frontmatter);
  } catch {
    try {
      parsed = YAML.parse(quoteColonPlainScalars(frontmatter));
    } catch {
      return false;
    }
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  return (
    parseFrontmatterBoolean((parsed as Record<string, unknown>)["disable-model-invocation"]) ===
    true
  );
}

function withDisableModelInvocation(skillMd: string): {
  readonly text: string;
  readonly changed: boolean;
} {
  const match = FRONTMATTER_BLOCK.exec(skillMd);
  if (match === null) {
    return {
      text: `---\ndisable-model-invocation: true\n---\n\n${skillMd}`,
      changed: true,
    };
  }
  const open = match[1] ?? "---\n";
  const body = match[2] ?? "";
  const close = match[3] ?? "\n---\n";
  if (frontmatterDisablesModelInvocation(body)) {
    return { text: skillMd, changed: false };
  }
  const rest = skillMd.slice(match[0].length);
  const nextBody = DISABLE_MODEL_INVOCATION_LINE.test(body)
    ? body.replace(DISABLE_MODEL_INVOCATION_LINE, "disable-model-invocation: true")
    : `${body}${body.endsWith("\n") ? "" : "\n"}disable-model-invocation: true`;
  return { text: `${open}${nextBody}${close}${rest}`, changed: true };
}

const make = Effect.gen(function* () {
  const skillStore = yield* SkillStore.SkillStore;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const productsOption = yield* Effect.serviceOption(ProductStore.ProductStore);
  const resolverOption = yield* Effect.serviceOption(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  );

  const isWindows = platform === "win32";
  const skillsCacheRoot = path.join(config.stateDir, "moorage", "skills");
  const bundlesRoot = path.join(skillsCacheRoot, "bundles");
  const claudeRoot = path.join(skillsCacheRoot, "claude");
  const piRoot = path.join(skillsCacheRoot, "pi");

  const bundleLock = yield* KeyedLock.make<string>();
  const claudeLock = yield* KeyedLock.make<string>();
  const piLock = yield* KeyedLock.make<string>();
  const worktreeLock = yield* KeyedLock.make<string>();
  const excludeLock = yield* KeyedLock.make<string>();
  const sessionSnapshots = yield* Ref.make(new Map<string, SkillSessionSnapshot>());

  const samePath = (left: string, right: string) =>
    isWindows ? left.toLowerCase() === right.toLowerCase() : left === right;

  // Untraced internal helpers covered by SkillMaterializer.prepareForThread.
  const makeWritableRecursive = Effect.fnUntraced(function* (
    targetPath: string,
  ): Effect.fn.Return<void> {
    if (isWindows) return;
    // Never follow symlinks when restoring permissions so read-only bundle caches stay protected.
    const isSymlink = yield* fileSystem.readLink(targetPath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isSymlink) return;
    const info = yield* fileSystem.stat(targetPath).pipe(Effect.orElseSucceed(() => undefined));
    if (info === undefined) return;
    if (info.type === "Directory") {
      yield* fileSystem.chmod(targetPath, 0o755).pipe(Effect.ignore);
      const children = yield* fileSystem
        .readDirectory(targetPath)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const child of children) {
        yield* makeWritableRecursive(path.join(targetPath, child));
      }
    } else if (info.type === "File") {
      yield* fileSystem.chmod(targetPath, 0o644).pipe(Effect.ignore);
    }
  });

  const removePathForce = Effect.fnUntraced(function* (targetPath: string) {
    const isSymlink = yield* fileSystem.readLink(targetPath).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isSymlink) {
      yield* fileSystem.remove(targetPath, { force: true }).pipe(Effect.ignore);
      return;
    }
    yield* makeWritableRecursive(targetPath);
    yield* fileSystem.remove(targetPath, { recursive: true, force: true }).pipe(Effect.ignore);
  });

  const runGit = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("git", [...args], {
            cwd,
            stdin: "ignore",
            stderr: "ignore",
          }),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return { exitCode: Number(exitCode), stdout };
      }),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  const writeFilesIntoDir = Effect.fnUntraced(function* (
    rootDir: string,
    files: ReadonlyArray<MoorageSkillFile>,
    stage: SkillMaterializationError["stage"],
  ) {
    const subdirs = new Set<string>();
    for (const file of files) {
      const normalized = normalizeAndValidatePath(file.path);
      if (normalized === null) {
        return yield* new SkillMaterializationError({
          stage,
          path: file.path,
          cause: "Invalid bundle file path",
        });
      }
      const segments = normalized.split("/");
      const dest = path.join(rootDir, ...segments);
      let cursor = rootDir;
      for (let index = 0; index < segments.length - 1; index += 1) {
        cursor = path.join(cursor, segments[index]!);
        subdirs.add(cursor);
      }
      if (segments.length > 1) {
        yield* fileSystem
          .makeDirectory(path.dirname(dest), { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) => new SkillMaterializationError({ stage, path: path.dirname(dest), cause }),
            ),
          );
      }
      yield* fileSystem
        .writeFileString(dest, file.text)
        .pipe(
          Effect.mapError((cause) => new SkillMaterializationError({ stage, path: dest, cause })),
        );
      if (!isWindows) {
        yield* fileSystem
          .chmod(dest, file.executable ? 0o555 : 0o444)
          .pipe(
            Effect.mapError((cause) => new SkillMaterializationError({ stage, path: dest, cause })),
          );
      }
    }
    if (!isWindows) {
      const deepestFirst = [...subdirs].toSorted((left, right) => right.length - left.length);
      for (const dir of deepestFirst) {
        yield* fileSystem
          .chmod(dir, 0o555)
          .pipe(
            Effect.mapError((cause) => new SkillMaterializationError({ stage, path: dir, cause })),
          );
      }
      yield* fileSystem
        .chmod(rootDir, 0o555)
        .pipe(
          Effect.mapError(
            (cause) => new SkillMaterializationError({ stage, path: rootDir, cause }),
          ),
        );
    }
  });

  const materializeBundleDir = Effect.fnUntraced(function* (
    cacheKey: string,
    files: ReadonlyArray<MoorageSkillFile>,
  ) {
    return yield* bundleLock.withLock(
      cacheKey,
      Effect.gen(function* () {
        const targetDir = path.join(bundlesRoot, cacheKey);
        const alreadyPresent = yield* fileSystem
          .exists(path.join(targetDir, "SKILL.md"))
          .pipe(Effect.orElseSucceed(() => false));
        if (alreadyPresent) return targetDir;

        yield* fileSystem.makeDirectory(bundlesRoot, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new SkillMaterializationError({
                stage: "bundle-cache",
                path: bundlesRoot,
                cause,
              }),
          ),
        );
        const tempDir = yield* fileSystem
          .makeTempDirectory({
            directory: bundlesRoot,
            prefix: `.tmp-${cacheKey.slice(0, 12)}-`,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({
                  stage: "bundle-cache",
                  path: bundlesRoot,
                  cause,
                }),
            ),
          );

        return yield* Effect.gen(function* () {
          yield* writeFilesIntoDir(tempDir, files, "bundle-cache");
          yield* fileSystem.rename(tempDir, targetDir).pipe(
            Effect.catch((renameCause) =>
              Effect.gen(function* () {
                const racedWinner = yield* fileSystem
                  .exists(path.join(targetDir, "SKILL.md"))
                  .pipe(Effect.orElseSucceed(() => false));
                if (racedWinner) {
                  yield* removePathForce(tempDir);
                  return;
                }
                return yield* new SkillMaterializationError({
                  stage: "bundle-cache",
                  path: targetDir,
                  cause: renameCause,
                });
              }),
            ),
          );
          return targetDir;
        }).pipe(Effect.onError(() => removePathForce(tempDir)));
      }),
    );
  });

  const ensureSkillBundles = Effect.fnUntraced(function* (
    resolvedSkills: ReadonlyArray<MoorageResolvedSkill>,
  ) {
    const entries: Array<{
      readonly skill: MoorageResolvedSkill;
      readonly bundleDir: string;
      readonly effectiveDir: string;
      readonly effectiveFiles: ReadonlyArray<MoorageSkillFile>;
    }> = [];

    for (const skill of resolvedSkills) {
      const baseDir = path.join(bundlesRoot, skill.digest);
      const needsOnRequestCheck = skill.mode === "on_request";
      const baseExists = yield* fileSystem
        .exists(path.join(baseDir, "SKILL.md"))
        .pipe(Effect.orElseSucceed(() => false));

      let files: ReadonlyArray<MoorageSkillFile> | undefined;
      if (!baseExists || needsOnRequestCheck || isWindows) {
        files = yield* skillStore
          .readRevisionFiles(skill.name, skill.effectiveRev)
          .pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({ stage: "bundle-cache", path: skill.name, cause }),
            ),
          );
      }

      const bundleDir = baseExists ? baseDir : yield* materializeBundleDir(skill.digest, files!);

      let effectiveDir = bundleDir;
      let effectiveFiles = files ?? [];
      if (needsOnRequestCheck && files !== undefined) {
        const skillMd = files.find((file) => file.path === "SKILL.md");
        if (skillMd !== undefined) {
          const transformed = withDisableModelInvocation(skillMd.text);
          if (transformed.changed) {
            effectiveFiles = files.map((file) =>
              file.path === "SKILL.md" ? { ...file, text: transformed.text } : file,
            );
            effectiveDir = yield* materializeBundleDir(
              `${skill.digest}-on-request`,
              effectiveFiles,
            );
          }
        }
      }

      entries.push({ skill, bundleDir, effectiveDir, effectiveFiles });
    }
    return entries;
  });

  const stageDirectoryEntry = Effect.fnUntraced(function* (
    destPath: string,
    targetDir: string,
    files: ReadonlyArray<MoorageSkillFile>,
    stage: SkillMaterializationError["stage"],
  ) {
    if (!isWindows) {
      yield* fileSystem
        .symlink(targetDir, destPath)
        .pipe(
          Effect.mapError(
            (cause) => new SkillMaterializationError({ stage, path: destPath, cause }),
          ),
        );
      return;
    }
    yield* fileSystem
      .makeDirectory(destPath, { recursive: true })
      .pipe(
        Effect.mapError((cause) => new SkillMaterializationError({ stage, path: destPath, cause })),
      );
    yield* writeFilesIntoDir(destPath, files, stage);
  });

  const materializeClaudePlugin = Effect.fnUntraced(function* (
    setDigest: string,
    entries: ReadonlyArray<{
      readonly skill: MoorageResolvedSkill;
      readonly effectiveDir: string;
      readonly effectiveFiles: ReadonlyArray<MoorageSkillFile>;
    }>,
  ) {
    return yield* claudeLock.withLock(
      setDigest,
      Effect.gen(function* () {
        const pluginDir = path.join(claudeRoot, setDigest);
        const manifestPath = path.join(pluginDir, ".claude-plugin", "plugin.json");
        if (yield* fileSystem.exists(manifestPath).pipe(Effect.orElseSucceed(() => false))) {
          return pluginDir;
        }

        yield* fileSystem
          .makeDirectory(claudeRoot, { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({ stage: "claude-plugin", path: claudeRoot, cause }),
            ),
          );
        const tempDir = yield* fileSystem
          .makeTempDirectory({
            directory: claudeRoot,
            prefix: `.tmp-${setDigest.slice(0, 12)}-`,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({
                  stage: "claude-plugin",
                  path: claudeRoot,
                  cause,
                }),
            ),
          );

        return yield* Effect.gen(function* () {
          const pluginMetaDir = path.join(tempDir, ".claude-plugin");
          const pluginSkillsDir = path.join(tempDir, "skills");
          const tempManifestPath = path.join(pluginMetaDir, "plugin.json");

          yield* fileSystem.makeDirectory(pluginMetaDir, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({
                  stage: "claude-plugin",
                  path: pluginMetaDir,
                  cause,
                }),
            ),
          );
          yield* fileSystem.makeDirectory(pluginSkillsDir, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({
                  stage: "claude-plugin",
                  path: pluginSkillsDir,
                  cause,
                }),
            ),
          );
          yield* fileSystem.writeFileString(tempManifestPath, CLAUDE_PLUGIN_MANIFEST).pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({
                  stage: "claude-plugin",
                  path: tempManifestPath,
                  cause,
                }),
            ),
          );

          for (const entry of entries) {
            yield* stageDirectoryEntry(
              path.join(pluginSkillsDir, entry.skill.name),
              entry.effectiveDir,
              entry.effectiveFiles,
              "claude-plugin",
            );
          }

          if (!isWindows) {
            yield* fileSystem.chmod(tempManifestPath, 0o444).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({
                    stage: "claude-plugin",
                    path: tempManifestPath,
                    cause,
                  }),
              ),
            );
            yield* fileSystem.chmod(pluginMetaDir, 0o555).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({
                    stage: "claude-plugin",
                    path: pluginMetaDir,
                    cause,
                  }),
              ),
            );
            yield* fileSystem.chmod(pluginSkillsDir, 0o555).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({
                    stage: "claude-plugin",
                    path: pluginSkillsDir,
                    cause,
                  }),
              ),
            );
            yield* fileSystem
              .chmod(tempDir, 0o555)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new SkillMaterializationError({ stage: "claude-plugin", path: tempDir, cause }),
                ),
              );
          }

          yield* fileSystem.rename(tempDir, pluginDir).pipe(
            Effect.catch((renameCause) =>
              Effect.gen(function* () {
                if (
                  yield* fileSystem.exists(manifestPath).pipe(Effect.orElseSucceed(() => false))
                ) {
                  yield* removePathForce(tempDir);
                  return;
                }
                return yield* new SkillMaterializationError({
                  stage: "claude-plugin",
                  path: pluginDir,
                  cause: renameCause,
                });
              }),
            ),
          );
          return pluginDir;
        }).pipe(Effect.onError(() => removePathForce(tempDir)));
      }),
    );
  });

  const materializePiSkills = Effect.fnUntraced(function* (
    setDigest: string,
    entries: ReadonlyArray<{
      readonly skill: MoorageResolvedSkill;
      readonly effectiveDir: string;
      readonly effectiveFiles: ReadonlyArray<MoorageSkillFile>;
    }>,
  ) {
    return yield* piLock.withLock(
      setDigest,
      Effect.gen(function* () {
        const piSetDir = path.join(piRoot, setDigest);
        const readyPath = path.join(piSetDir, ".ready");
        const skillDirs = entries.map((entry) => path.join(piSetDir, entry.skill.name));
        if (yield* fileSystem.exists(readyPath).pipe(Effect.orElseSucceed(() => false))) {
          return skillDirs;
        }

        yield* fileSystem
          .makeDirectory(piRoot, { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) => new SkillMaterializationError({ stage: "pi-skills", path: piRoot, cause }),
            ),
          );
        const tempDir = yield* fileSystem
          .makeTempDirectory({
            directory: piRoot,
            prefix: `.tmp-${setDigest.slice(0, 12)}-`,
          })
          .pipe(
            Effect.mapError(
              (cause) => new SkillMaterializationError({ stage: "pi-skills", path: piRoot, cause }),
            ),
          );

        return yield* Effect.gen(function* () {
          for (const entry of entries) {
            yield* stageDirectoryEntry(
              path.join(tempDir, entry.skill.name),
              entry.effectiveDir,
              entry.effectiveFiles,
              "pi-skills",
            );
          }
          const tempReadyPath = path.join(tempDir, ".ready");
          yield* fileSystem
            .writeFileString(tempReadyPath, "")
            .pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({ stage: "pi-skills", path: tempReadyPath, cause }),
              ),
            );
          if (!isWindows) {
            yield* fileSystem.chmod(tempReadyPath, 0o444).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({
                    stage: "pi-skills",
                    path: tempReadyPath,
                    cause,
                  }),
              ),
            );
            yield* fileSystem
              .chmod(tempDir, 0o555)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new SkillMaterializationError({ stage: "pi-skills", path: tempDir, cause }),
                ),
              );
          }
          yield* fileSystem.rename(tempDir, piSetDir).pipe(
            Effect.catch((renameCause) =>
              Effect.gen(function* () {
                if (yield* fileSystem.exists(readyPath).pipe(Effect.orElseSucceed(() => false))) {
                  yield* removePathForce(tempDir);
                  return;
                }
                return yield* new SkillMaterializationError({
                  stage: "pi-skills",
                  path: piSetDir,
                  cause: renameCause,
                });
              }),
            ),
          );
          return skillDirs;
        }).pipe(Effect.onError(() => removePathForce(tempDir)));
      }),
    );
  });

  const ensureGitExclude = Effect.fnUntraced(function* (excludePath: string) {
    yield* excludeLock.withLock(
      excludePath,
      Effect.gen(function* () {
        yield* fileSystem.makeDirectory(path.dirname(excludePath), { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new SkillMaterializationError({
                stage: "worktree-stage",
                path: path.dirname(excludePath),
                cause,
              }),
          ),
        );
        const existing = yield* fileSystem
          .readFileString(excludePath)
          .pipe(Effect.orElseSucceed(() => ""));
        const alreadyListed = existing
          .split(/\r?\n/)
          .some((line) => line.trim() === WORKTREE_EXCLUDE_PATTERN);
        if (alreadyListed) return;
        const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        yield* fileSystem
          .writeFileString(excludePath, `${existing}${prefix}${WORKTREE_EXCLUDE_PATTERN}\n`)
          .pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({
                  stage: "worktree-stage",
                  path: excludePath,
                  cause,
                }),
            ),
          );
      }),
    );
  });

  const isGitPathUntracked = Effect.fnUntraced(function* (
    worktreeReal: string,
    relativePosixPath: string,
  ) {
    // Exit 1 means untracked; exit 0 means tracked; any other failure fails closed.
    const result = yield* runGit(worktreeReal, [
      "ls-files",
      "--error-unmatch",
      "--",
      relativePosixPath,
    ]);
    return result !== null && result.exitCode === 1;
  });

  const stageIsolatedWorktree = Effect.fnUntraced(function* (input: {
    readonly workspaceRoot: string | null | undefined;
    readonly worktreePath: string | null | undefined;
    readonly entries: ReadonlyArray<{
      readonly skill: MoorageResolvedSkill;
      readonly effectiveDir: string;
      readonly effectiveFiles: ReadonlyArray<MoorageSkillFile>;
    }>;
  }) {
    if (!input.worktreePath || !input.workspaceRoot) {
      return { worktreeStaged: false, skippedTrackedSkills: [] as ReadonlyArray<string> };
    }
    const worktreeReal = yield* fileSystem
      .realPath(input.worktreePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    const rootReal = yield* fileSystem
      .realPath(input.workspaceRoot)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (worktreeReal === undefined || rootReal === undefined || samePath(worktreeReal, rootReal)) {
      return { worktreeStaged: false, skippedTrackedSkills: [] as ReadonlyArray<string> };
    }

    // Confirm this folder is itself a git checkout/worktree root (guards multi-repo task folders).
    const toplevel = yield* runGit(worktreeReal, ["rev-parse", "--show-toplevel"]);
    if (toplevel === null || toplevel.exitCode !== 0 || toplevel.stdout.trim().length === 0) {
      return { worktreeStaged: false, skippedTrackedSkills: [] as ReadonlyArray<string> };
    }
    const toplevelReal = yield* fileSystem
      .realPath(toplevel.stdout.trim())
      .pipe(Effect.orElseSucceed(() => undefined));
    if (toplevelReal === undefined || !samePath(toplevelReal, worktreeReal)) {
      return { worktreeStaged: false, skippedTrackedSkills: [] as ReadonlyArray<string> };
    }

    const excludeQuery = yield* runGit(worktreeReal, ["rev-parse", "--git-path", "info/exclude"]);
    if (
      excludeQuery === null ||
      excludeQuery.exitCode !== 0 ||
      excludeQuery.stdout.trim().length === 0
    ) {
      return { worktreeStaged: false, skippedTrackedSkills: [] as ReadonlyArray<string> };
    }
    const excludePath = path.resolve(worktreeReal, excludeQuery.stdout.trim());

    return yield* worktreeLock.withLock(
      worktreeReal,
      Effect.gen(function* () {
        const skillsDir = path.join(worktreeReal, ".agents", "skills");
        const skippedTrackedSkills: Array<string> = [];
        const expectedEntryNames = new Set(
          input.entries.map((entry) => `${WORKTREE_SKILL_PREFIX}${entry.skill.name}`),
        );

        if (input.entries.length === 0) {
          if (yield* fileSystem.exists(skillsDir).pipe(Effect.orElseSucceed(() => false))) {
            const existingEntries = yield* fileSystem
              .readDirectory(skillsDir)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
            for (const entryName of existingEntries) {
              if (!entryName.startsWith(WORKTREE_SKILL_PREFIX)) continue;
              if (yield* isGitPathUntracked(worktreeReal, `.agents/skills/${entryName}`)) {
                yield* removePathForce(path.join(skillsDir, entryName));
              }
            }
          }
          return { worktreeStaged: false, skippedTrackedSkills };
        }

        yield* ensureGitExclude(excludePath);
        yield* fileSystem
          .makeDirectory(skillsDir, { recursive: true })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SkillMaterializationError({ stage: "worktree-stage", path: skillsDir, cause }),
            ),
          );

        let stagedCount = 0;
        for (const entry of input.entries) {
          const entryName = `${WORKTREE_SKILL_PREFIX}${entry.skill.name}`;
          const relPath = `.agents/skills/${entryName}`;
          const untracked = yield* isGitPathUntracked(worktreeReal, relPath);
          if (!untracked) {
            skippedTrackedSkills.push(entry.skill.name);
            continue;
          }
          const entryPath = path.join(skillsDir, entryName);
          if (!isWindows) {
            const existingTarget = yield* fileSystem
              .readLink(entryPath)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (existingTarget === entry.effectiveDir) {
              stagedCount += 1;
              continue;
            }
            yield* removePathForce(entryPath);
            yield* fileSystem.symlink(entry.effectiveDir, entryPath).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({
                    stage: "worktree-stage",
                    path: entryPath,
                    cause,
                  }),
              ),
            );
            stagedCount += 1;
          } else {
            const digestMarkerPath = path.join(entryPath, ".moorage-source");
            const existingSource = yield* fileSystem
              .readFileString(digestMarkerPath)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (existingSource === entry.effectiveDir) {
              stagedCount += 1;
              continue;
            }
            yield* removePathForce(entryPath);
            yield* stageDirectoryEntry(
              entryPath,
              entry.effectiveDir,
              entry.effectiveFiles,
              "worktree-stage",
            );
            yield* fileSystem.writeFileString(digestMarkerPath, entry.effectiveDir).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillMaterializationError({
                    stage: "worktree-stage",
                    path: digestMarkerPath,
                    cause,
                  }),
              ),
            );
            stagedCount += 1;
          }
        }

        const existingEntries = yield* fileSystem
          .readDirectory(skillsDir)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        for (const entryName of existingEntries) {
          if (!entryName.startsWith(WORKTREE_SKILL_PREFIX) || expectedEntryNames.has(entryName)) {
            continue;
          }
          if (yield* isGitPathUntracked(worktreeReal, `.agents/skills/${entryName}`)) {
            yield* removePathForce(path.join(skillsDir, entryName));
          }
        }

        return { worktreeStaged: stagedCount > 0, skippedTrackedSkills };
      }),
    );
  });

  const recordSessionSnapshot = Effect.fn("SkillMaterializer.recordSessionSnapshot")(function* (
    sessionId: string,
    snapshot: SkillSessionSnapshot,
  ) {
    yield* Ref.update(sessionSnapshots, (current) => {
      const next = new Map(current);
      next.delete(sessionId);
      next.set(sessionId, snapshot);
      if (next.size > MAX_SESSION_SNAPSHOTS) {
        const oldest = next.keys().next().value;
        if (oldest !== undefined) next.delete(oldest);
      }
      return next;
    });
  });

  const getSessionSnapshot = Effect.fn("SkillMaterializer.getSessionSnapshot")(function* (
    sessionId: string,
  ) {
    return (yield* Ref.get(sessionSnapshots)).get(sessionId);
  });

  const resolveProjectSlug = Effect.fnUntraced(function* (input: PrepareThreadSkillsInput) {
    if (input.projectSlug) return input.projectSlug;
    let effect = resolveMoorageProjectForWorkspaceRoot(input.workspaceRoot);
    if (Option.isSome(productsOption)) {
      effect = effect.pipe(Effect.provideService(ProductStore.ProductStore, productsOption.value));
    }
    if (Option.isSome(resolverOption)) {
      effect = effect.pipe(
        Effect.provideService(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
          resolverOption.value,
        ),
      );
    }
    const resolved = yield* effect;
    return resolved?.projectSlug ?? null;
  });

  const prepareForThread = Effect.fn("SkillMaterializer.prepareForThread")(function* (
    input: PrepareThreadSkillsInput,
  ): Effect.fn.Return<PreparedThreadSkills | null, SkillMaterializationError> {
    const projectSlug = yield* resolveProjectSlug(input);
    if (projectSlug === null) return null;

    const resolvedSet = yield* skillStore
      .resolveForProject(projectSlug)
      .pipe(
        Effect.mapError(
          (cause) => new SkillMaterializationError({ stage: "resolve", path: projectSlug, cause }),
        ),
      );

    if (input.sessionId !== undefined) {
      const recordedAt = yield* Clock.currentTimeMillis;
      yield* recordSessionSnapshot(input.sessionId, {
        projectSlug,
        setDigest: resolvedSet.setDigest,
        skills: resolvedSet.skills.map((skill) => ({
          name: skill.name,
          rev: skill.effectiveRev,
          digest: skill.digest,
        })),
        recordedAt,
      });
    }

    if (resolvedSet.skills.length === 0) {
      // Still prune stale staged links when a Project's last active skill is turned off.
      yield* stageIsolatedWorktree({
        workspaceRoot: input.workspaceRoot,
        worktreePath: input.worktreePath,
        entries: [],
      });
      return null;
    }

    const entries = yield* ensureSkillBundles(resolvedSet.skills);
    const [claudePluginDir, piSkillDirs, worktree] = yield* Effect.all(
      [
        materializeClaudePlugin(resolvedSet.setDigest, entries),
        materializePiSkills(resolvedSet.setDigest, entries),
        stageIsolatedWorktree({
          workspaceRoot: input.workspaceRoot,
          worktreePath: input.worktreePath,
          entries,
        }),
      ],
      { concurrency: "unbounded" },
    );

    const bundleDirs = Object.fromEntries(
      entries.map((entry) => [entry.skill.name, entry.bundleDir]),
    );

    return {
      projectSlug,
      setDigest: resolvedSet.setDigest,
      skills: resolvedSet.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        mode: skill.mode,
        effectiveRev: skill.effectiveRev,
        digest: skill.digest,
        hasScripts: skill.hasScripts,
      })),
      claudePluginDir,
      piSkillDirs,
      worktreeStaged: worktree.worktreeStaged,
      bundleDirs,
      skippedTrackedSkills: worktree.skippedTrackedSkills,
    };
  });

  return SkillMaterializer.of({
    prepareForThread,
    getSessionSnapshot,
    recordSessionSnapshot,
  });
});

export const layer = Layer.effect(SkillMaterializer, make);
