import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  buildMoorageSkillsContext,
  MOORAGE_SKILLS_CONTEXT_MAX_BYTES,
} from "@t3tools/provider-core/server/moorageWorkInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { agentTools, listAgentTools } from "../../mcp/resolveAgentTools.ts";
import { claudeEffectiveQueryPolicyKey } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "../../provider/CodexDeveloperInstructions.ts";
import { discoverClaudeSkills } from "../../provider/Drivers/ClaudeSkills.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as SkillMaterializer from "./SkillMaterializer.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillStore from "./SkillStore.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };

const skillMd = (name: string, description: string, extraFrontmatter = "", body = "Follow this.") =>
  `---\nname: ${name}\ndescription: ${description}${extraFrontmatter ? `\n${extraFrontmatter}` : ""}\n---\n\n${body}\n`;

const makeWritableTree = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const isSymlink = yield* fileSystem.readLink(root).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isSymlink) return;
    const info = yield* fileSystem.stat(root).pipe(Effect.orElseSucceed(() => undefined));
    if (info === undefined) return;
    if (info.type === "Directory") {
      yield* fileSystem.chmod(root, 0o755).pipe(Effect.ignore);
      const entries = yield* fileSystem
        .readDirectory(root)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const entry of entries) {
        yield* makeWritableTree(fileSystem, path, path.join(root, entry));
      }
    } else if (info.type === "File") {
      yield* fileSystem.chmod(root, 0o644).pipe(Effect.ignore);
    }
  });

const makeLayer = () => {
  const products = ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory));
  const skills = SkillStore.layer.pipe(
    Layer.provide(SkillsDatabase.layerMemory),
    Layer.provide(products),
  );
  const materializer = SkillMaterializer.layer.pipe(Layer.provide(skills), Layer.provide(products));
  // Restore write bits on read-only cache directories before layerTest removes its temp dir.
  const cacheCleanup = Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* Effect.addFinalizer(() =>
        makeWritableTree(fileSystem, path, path.join(config.stateDir, "moorage", "skills")),
      );
    }),
  );
  return Layer.mergeAll(products, skills, materializer, cacheCleanup).pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "moorage-skill-materializer-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
      ),
    ),
  );
};

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", [...args], {
          cwd,
          stdin: "ignore",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout, stderr };
    }),
  );

const mustGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const result = yield* runGit(cwd, args);
    assert.strictEqual(
      result.exitCode,
      0,
      `git ${args.join(" ")} failed (${result.exitCode}): ${result.stderr}`,
    );
    return result.stdout;
  });

const createGitRepoWithWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "moorage-git-skills-" });
  const mainRepo = path.join(tempRoot, "repo");
  const worktreeDir = path.join(tempRoot, "wt-feature");
  yield* fileSystem.makeDirectory(mainRepo, { recursive: true });
  yield* mustGit(mainRepo, ["init", "-b", "main"]);
  yield* mustGit(mainRepo, ["config", "user.email", "test@example.com"]);
  yield* mustGit(mainRepo, ["config", "user.name", "Test User"]);
  yield* fileSystem.writeFileString(path.join(mainRepo, "README.md"), "# Demo\n");
  yield* mustGit(mainRepo, ["add", "README.md"]);
  yield* mustGit(mainRepo, ["commit", "-m", "initial"]);
  yield* mustGit(mainRepo, ["worktree", "add", "-b", "feature/skills", worktreeDir]);
  return { tempRoot, mainRepo, worktreeDir };
});

describe("SkillMaterializer", () => {
  it.live(
    "stages read-only bundles atomically with 0444/0555 modes, Claude plugin layout (with on_request), Pi dirs, and session snapshots",
    () =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        const materializer = yield* SkillMaterializer.SkillMaterializer;
        const products = yield* ProductStore.ProductStore;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;

        const product = yield* products.addProduct({ name: "Acme" });
        const project = yield* products.addProject({
          product: product.slug,
          repository: "github.com/acme/app",
        });

        const listedSkill = yield* store.create(
          {
            name: "deploy-check",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("deploy-check", "Verify deployment checklists."),
                executable: false,
              },
              {
                path: "references/checklist.md",
                text: "# Checklist\n- Run smoke tests\n",
                executable: false,
              },
              {
                path: "scripts/verify.sh",
                text: "#!/bin/sh\necho ok\n",
                executable: true,
              },
            ],
            initialMode: "listed",
          },
          PERSON,
        );

        yield* store.create(
          {
            name: "manual-release",
            scope: { kind: "project", slug: project.slug },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("manual-release", "Cut a production release when explicitly asked."),
                executable: false,
              },
            ],
            initialMode: "on_request",
          },
          PERSON,
        );

        // Concurrent prepares for the same digest must both succeed cleanly without partial reads.
        const [first, second] = yield* Effect.all(
          [
            materializer.prepareForThread({
              workspaceRoot: null,
              projectSlug: project.slug,
              sessionId: "session-1",
            }),
            materializer.prepareForThread({
              workspaceRoot: null,
              projectSlug: project.slug,
              sessionId: "session-2",
            }),
          ],
          { concurrency: "unbounded" },
        );

        assert.isNotNull(first);
        assert.isNotNull(second);
        assert.strictEqual(first.setDigest, second.setDigest);
        assert.isDefined(first.claudePluginDir);
        assert.strictEqual(first.piSkillDirs?.length, 2);

        const bundleDir = path.join(
          config.stateDir,
          "moorage",
          "skills",
          "bundles",
          listedSkill.skill.headDigest,
        );
        assert.strictEqual(first.bundleDirs["deploy-check"], bundleDir);

        if (platform !== "win32") {
          const skillMdMode =
            (yield* fileSystem.stat(path.join(bundleDir, "SKILL.md"))).mode & 0o777;
          const refMode =
            (yield* fileSystem.stat(path.join(bundleDir, "references", "checklist.md"))).mode &
            0o777;
          const scriptMode =
            (yield* fileSystem.stat(path.join(bundleDir, "scripts", "verify.sh"))).mode & 0o777;
          const dirMode = (yield* fileSystem.stat(bundleDir)).mode & 0o777;
          const scriptsDirMode =
            (yield* fileSystem.stat(path.join(bundleDir, "scripts"))).mode & 0o777;
          assert.strictEqual(skillMdMode, 0o444);
          assert.strictEqual(refMode, 0o444);
          assert.strictEqual(scriptMode, 0o555);
          assert.strictEqual(dirMode, 0o555);
          assert.strictEqual(scriptsDirMode, 0o555);
        }

        // Verify Claude plugin manifest and skills/<name>/SKILL.md discovery.
        const manifestText = yield* fileSystem.readFileString(
          path.join(first.claudePluginDir!, ".claude-plugin", "plugin.json"),
        );
        assert.deepStrictEqual(JSON.parse(manifestText), {
          name: "moorage",
          version: "1.0.0",
          description: "Moorage managed skills",
        });

        const onRequestSkillMd = yield* fileSystem.readFileString(
          path.join(first.claudePluginDir!, "skills", "manual-release", "SKILL.md"),
        );
        assert.include(onRequestSkillMd, "disable-model-invocation: true");

        const emptyClaudeHome = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "moorage-claude-home-",
        });
        const discoveredClaude = yield* discoverClaudeSkills(
          { homePath: emptyClaudeHome },
          undefined,
          {},
          [first.claudePluginDir!],
        );
        const byName = new Map(discoveredClaude.map((skill) => [skill.name, skill]));
        assert.isDefined(byName.get("moorage:deploy-check"));
        assert.isUndefined(byName.get("moorage:deploy-check")?.userInvocationOnly);
        assert.isDefined(byName.get("moorage:manual-release"));
        assert.strictEqual(byName.get("moorage:manual-release")?.userInvocationOnly, true);

        // Verify Pi per-thread --skill directories on disk (including on_request disable-model-invocation).
        for (const piDir of first.piSkillDirs ?? []) {
          assert.isTrue(yield* fileSystem.exists(path.join(piDir, "SKILL.md")));
        }
        const piManualReleaseDir = (first.piSkillDirs ?? []).find((dir) =>
          dir.endsWith("manual-release"),
        );
        assert.isDefined(piManualReleaseDir);
        assert.include(
          yield* fileSystem.readFileString(path.join(piManualReleaseDir!, "SKILL.md")),
          "disable-model-invocation: true",
        );

        // Verify session snapshot recorded active versions and updates on publish.
        const snapshotBefore = yield* materializer.getSessionSnapshot("session-1");
        assert.isDefined(snapshotBefore);
        assert.strictEqual(snapshotBefore?.setDigest, first.setDigest);
        assert.deepStrictEqual(
          snapshotBefore?.skills.map((entry) => ({ name: entry.name, rev: entry.rev })),
          [
            { name: "deploy-check", rev: 1 },
            { name: "manual-release", rev: 1 },
          ],
        );

        // Publish rev 2 and confirm digest, fingerprint, Claude policy key, and snapshot update.
        yield* store.publish(
          {
            name: "deploy-check",
            expectedRevision: listedSkill.skill.revision,
            changes: [
              {
                path: "SKILL.md",
                text: skillMd("deploy-check", "Verify updated deployment checklists.", "", "v2"),
              },
            ],
          },
          PERSON,
        );
        const updated = yield* materializer.prepareForThread({
          workspaceRoot: null,
          projectSlug: project.slug,
          sessionId: "session-1",
        });
        assert.isNotNull(updated);
        assert.notStrictEqual(updated.setDigest, first.setDigest);
        assert.notStrictEqual(updated.claudePluginDir, first.claudePluginDir);

        const fpBefore = agentTools([], [], [], first).fingerprint;
        const fpAfter = agentTools([], [], [], updated).fingerprint;
        assert.notStrictEqual(fpBefore, fpAfter);

        const basePolicy = {
          permissionMode: "default" as const,
          installPermissionCallback: false,
        };
        const claudeKeyBefore = claudeEffectiveQueryPolicyKey(basePolicy, {
          moorageSkillsDigest: first.setDigest,
          ...(first.claudePluginDir === undefined
            ? {}
            : { mooragePluginDir: first.claudePluginDir }),
        });
        const claudeKeyAfter = claudeEffectiveQueryPolicyKey(basePolicy, {
          moorageSkillsDigest: updated.setDigest,
          ...(updated.claudePluginDir === undefined
            ? {}
            : { mooragePluginDir: updated.claudePluginDir }),
        });
        assert.notStrictEqual(claudeKeyBefore, claudeKeyAfter);

        const snapshotAfter = yield* materializer.getSessionSnapshot("session-1");
        assert.strictEqual(snapshotAfter?.setDigest, updated.setDigest);
        assert.strictEqual(
          snapshotAfter?.skills.find((entry) => entry.name === "deploy-check")?.rev,
          2,
        );
      }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it.live(
    "stages cleanly into an isolated git worktree with empty git status, refuses tracked paths, cleans stale entries, re-stages after git clean -fdx, and refuses main checkout / non-git folders",
    () =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        const materializer = yield* SkillMaterializer.SkillMaterializer;
        const products = yield* ProductStore.ProductStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;

        const product = yield* products.addProduct({ name: "Acme" });
        const project = yield* products.addProject({
          product: product.slug,
          repository: "github.com/acme/repo",
        });

        const alpha = yield* store.create(
          {
            name: "alpha",
            scope: { kind: "project", slug: project.slug },
            files: [
              { path: "SKILL.md", text: skillMd("alpha", "Alpha skill."), executable: false },
            ],
            initialMode: "listed",
          },
          PERSON,
        );
        yield* store.create(
          {
            name: "tracked-one",
            scope: { kind: "project", slug: project.slug },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("tracked-one", "Managed tracked-one."),
                executable: false,
              },
            ],
            initialMode: "listed",
          },
          PERSON,
        );

        const { tempRoot, mainRepo, worktreeDir } = yield* createGitRepoWithWorktree;

        // Track .agents/skills/moorage-tracked-one/SKILL.md in the worktree so staging must refuse to clobber it.
        const trackedDir = path.join(worktreeDir, ".agents", "skills", "moorage-tracked-one");
        const trackedFile = path.join(trackedDir, "SKILL.md");
        yield* fileSystem.makeDirectory(trackedDir, { recursive: true });
        yield* fileSystem.writeFileString(trackedFile, "REPO TRACKED CONTENT\n");
        yield* mustGit(worktreeDir, ["add", ".agents/skills/moorage-tracked-one/SKILL.md"]);
        yield* mustGit(worktreeDir, ["commit", "-m", "track custom skill"]);

        // Also place a non-Moorage local skill that must never be touched by stale cleanup.
        const localSkillFile = path.join(
          worktreeDir,
          ".agents",
          "skills",
          "team-local",
          "SKILL.md",
        );
        yield* fileSystem.makeDirectory(path.dirname(localSkillFile), { recursive: true });
        yield* fileSystem.writeFileString(localSkillFile, "TEAM LOCAL\n");
        yield* mustGit(worktreeDir, ["add", ".agents/skills/team-local/SKILL.md"]);
        yield* mustGit(worktreeDir, ["commit", "-m", "add local skill"]);

        // 1. Refuse main checkout: worktreePath === null and worktreePath === mainRepo.
        const onNullWorktree = yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: null,
          projectSlug: project.slug,
        });
        assert.isNotNull(onNullWorktree);
        assert.strictEqual(onNullWorktree.worktreeStaged, false);
        assert.isFalse(
          yield* fileSystem.exists(path.join(mainRepo, ".agents", "skills", "moorage-alpha")),
        );

        const onSameRoot = yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: mainRepo,
          projectSlug: project.slug,
        });
        assert.isNotNull(onSameRoot);
        assert.strictEqual(onSameRoot.worktreeStaged, false);
        assert.isFalse(
          yield* fileSystem.exists(path.join(mainRepo, ".agents", "skills", "moorage-alpha")),
        );

        // Refuse non-git folder (guards multi-repo task folders).
        const nonGitFolder = path.join(tempRoot, "task-folder");
        yield* fileSystem.makeDirectory(nonGitFolder, { recursive: true });
        const onNonGit = yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: nonGitFolder,
          projectSlug: project.slug,
        });
        assert.isNotNull(onNonGit);
        assert.strictEqual(onNonGit.worktreeStaged, false);
        assert.isFalse(
          yield* fileSystem.exists(path.join(nonGitFolder, ".agents", "skills", "moorage-alpha")),
        );

        // 2. Stage into isolated linked worktree.
        const staged = yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: worktreeDir,
          projectSlug: project.slug,
        });
        assert.isNotNull(staged);
        assert.strictEqual(staged.worktreeStaged, true);
        assert.deepStrictEqual(staged.skippedTrackedSkills, ["tracked-one"]);

        const alphaPath = path.join(worktreeDir, ".agents", "skills", "moorage-alpha");
        assert.isTrue(yield* fileSystem.exists(path.join(alphaPath, "SKILL.md")));
        if (platform !== "win32") {
          const linkTarget = yield* fileSystem.readLink(alphaPath);
          assert.strictEqual(linkTarget, staged.bundleDirs["alpha"]);
        }
        // Tracked skill stayed untouched.
        assert.strictEqual(yield* fileSystem.readFileString(trackedFile), "REPO TRACKED CONTENT\n");

        // git status --porcelain must be completely empty!
        const status = yield* mustGit(worktreeDir, ["status", "--porcelain"]);
        assert.strictEqual(status.trim(), "");

        // Exclude rule must have been appended once to the common info/exclude (idempotent across calls).
        const excludeRelative = (yield* mustGit(worktreeDir, [
          "rev-parse",
          "--git-path",
          "info/exclude",
        ])).trim();
        const excludeFile = path.resolve(worktreeDir, excludeRelative);
        yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: worktreeDir,
          projectSlug: project.slug,
        });
        const excludeLines = (yield* fileSystem.readFileString(excludeFile))
          .split(/\r?\n/)
          .filter((line) => line.trim() === ".agents/skills/moorage-*");
        assert.strictEqual(excludeLines.length, 1);

        // 3. git clean -fdx removes staged symlink; calling prepareForThread restores it cleanly.
        yield* mustGit(worktreeDir, ["clean", "-fdx"]);
        assert.isFalse(yield* fileSystem.exists(path.join(alphaPath, "SKILL.md")));
        const restaged = yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: worktreeDir,
          projectSlug: project.slug,
        });
        assert.isNotNull(restaged);
        assert.strictEqual(restaged.worktreeStaged, true);
        assert.isTrue(yield* fileSystem.exists(path.join(alphaPath, "SKILL.md")));
        assert.strictEqual((yield* mustGit(worktreeDir, ["status", "--porcelain"])).trim(), "");

        // 4. Disabling alpha cleans stale moorage-alpha without touching tracked or non-Moorage skills.
        yield* store.setBinding(
          {
            name: "alpha",
            target: { kind: "project", slug: project.slug },
            mode: "off",
            pinnedRev: null,
            expectedRevision: alpha.skill.revision,
          },
          PERSON,
        );
        yield* materializer.prepareForThread({
          workspaceRoot: mainRepo,
          worktreePath: worktreeDir,
          projectSlug: project.slug,
        });
        assert.isFalse(yield* fileSystem.exists(alphaPath));
        assert.strictEqual(yield* fileSystem.readFileString(trackedFile), "REPO TRACKED CONTENT\n");
        assert.strictEqual(yield* fileSystem.readFileString(localSkillFile), "TEAM LOCAL\n");
        assert.strictEqual((yield* mustGit(worktreeDir, ["status", "--porcelain"])).trim(), "");
      }).pipe(Effect.scoped, Effect.provide(makeLayer())),
  );

  it("caps compact Moorage Skills context strictly below 3,500 UTF-8 bytes and fits Codex limits", () => {
    const manySkills = Array.from({ length: 80 }, (_, index) => ({
      name: `skill-${String(index + 1).padStart(2, "0")}-workflow`,
      description: `Detailed operational runbook ${index + 1} with multibyte emoji 🚀 and guidance for safe execution across services and environments.`,
      mode: index % 5 === 0 ? ("on_request" as const) : ("listed" as const),
    }));

    const context = buildMoorageSkillsContext({ skills: manySkills, loadTools: "claude" });
    const bytes = Buffer.byteLength(context, "utf8");
    assert.isBelow(bytes, 3_500);
    assert.isAtMost(bytes, MOORAGE_SKILLS_CONTEXT_MAX_BYTES);
    assert.include(context, "skill_propose");
    assert.include(context, ".agents/skills/moorage-*");
    assert.include(context, "more; call `skill_list` to see all");
    assert.notInclude(context, "moorage:skill-01-workflow");

    const codexContext = buildCodexAdditionalContext(
      { model: "gpt-5" },
      {
        browser: true,
        device: true,
        work: true,
        skills: true,
        moorageSkills: {
          projectSlug: "app",
          setDigest: "a".repeat(64),
          skills: manySkills.map((skill) => ({
            ...skill,
            effectiveRev: 1,
            digest: "b".repeat(64),
            hasScripts: false,
          })),
        },
      },
    );
    assert.isDefined(codexContext.moorage_skills);
    assert.isBelow(Buffer.byteLength(codexContext.moorage_skills!.value, "utf8"), 3_500);
    for (const [key, entry] of Object.entries(codexContext)) {
      assert.isAtMost(
        Buffer.byteLength(entry.value, "utf8"),
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeded Codex per-entry cap`,
      );
    }
  });

  it("surfaces Moorage managed skills with source/version info, deduplicates staged entries, and flags shadowing in listAgentTools", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const projectId = ProjectId.make("project-1");
    const provider = (
      instanceId: ProviderInstanceId,
      skills: ReadonlyArray<{ readonly name: string; readonly enabled: boolean }>,
    ): ServerProvider =>
      ({
        instanceId,
        enabled: true,
        skills: skills.map((skill) => ({ ...skill, path: `/skills/${skill.name}` })),
      }) as unknown as ServerProvider;

    const listed = listAgentTools({
      settings: DEFAULT_SERVER_SETTINGS,
      projectId,
      overrides: undefined,
      providers: [
        provider(claude, [
          { name: "deploy", enabled: true },
          { name: "moorage:deploy", enabled: true },
        ]),
        provider(codex, [{ name: "moorage-shared-style", enabled: true }]),
      ],
      moorageSkills: {
        project: "app",
        product: "acme",
        setDigest: "a".repeat(64),
        brokenPins: [],
        skills: [
          {
            name: "deploy",
            description: "Managed deploy workflow",
            scope: { kind: "project", slug: "app" },
            mode: "listed",
            effectiveRev: 3,
            headRev: 3,
            stalePin: false,
            digest: "b".repeat(64),
            hasScripts: false,
            sourceTarget: { kind: "project", slug: "app" },
          },
          {
            name: "shared-style",
            description: "Shared coding conventions",
            scope: { kind: "shared" },
            mode: "listed",
            effectiveRev: 2,
            headRev: 2,
            stalePin: false,
            digest: "c".repeat(64),
            hasScripts: false,
            sourceTarget: { kind: "everywhere" },
          },
        ],
      },
    });

    const byName = new Map(listed.skills.map((skill) => [skill.name, skill]));
    assert.strictEqual(listed.skills.length, 3);
    assert.isUndefined(byName.get("moorage-shared-style"));

    const managedDeploy = byName.get("moorage:deploy");
    assert.isDefined(managedDeploy);
    assert.strictEqual(managedDeploy?.source, "moorage:project:app");
    assert.strictEqual(managedDeploy?.version, 3);
    assert.include(managedDeploy?.shadowWarning ?? "", 'Local skill "deploy"');

    const localDeploy = byName.get("deploy");
    assert.isDefined(localDeploy);
    assert.include(localDeploy?.shadowWarning ?? "", 'Moorage managed skill "moorage:deploy"');

    const sharedStyle = byName.get("moorage:shared-style");
    assert.isDefined(sharedStyle);
    assert.strictEqual(sharedStyle?.source, "moorage:shared");
    assert.strictEqual(sharedStyle?.version, 2);
    assert.isUndefined(sharedStyle?.shadowWarning);
  });
});
