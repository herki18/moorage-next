import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ProductsDatabase from "../../products/ProductsDatabase.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import { repositoryKey } from "../../products/repository.ts";
import * as SkillsDatabase from "../SkillsDatabase.ts";
import * as SkillStore from "../SkillStore.ts";
import * as SkillHandlers from "./handlers.ts";
import { MoorageSkillsToolkit } from "./tools.ts";

const HOME = EnvironmentId.make("home");
const THREAD = ThreadId.make("Fix skills");
const PERSON: MoorageWorkActor = { type: "person", name: null };
const TEST_PROJECT_ID = ProjectId.make("project:mcp-test");
const WORKSPACE_ROOT = "/workspace/wayfarer-app";
const REPOSITORY = "github.com/example/wayfarer-app";

const skillMd = (name: string, description: string, extraFrontmatter = "", body = "Follow this.") =>
  `---\nname: ${name}\ndescription: ${description}${extraFrontmatter ? `\n${extraFrontmatter}` : ""}\n---\n\n${body}\n`;

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  options?: { readonly outsideClient?: boolean },
): McpInvocationContext.McpInvocationScope => ({
  environmentId: HOME,
  requestNamespace: "provider-session-1",
  thread:
    options?.outsideClient === true
      ? undefined
      : {
          threadId: THREAD,
          providerSessionId: "provider-session-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
  client:
    options?.outsideClient === true
      ? { sessionId: "outside-1", label: "CLI", access: "full-access" }
      : undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const makeProject = (workspaceRoot: string): Project => ({
  id: TEST_PROJECT_ID,
  title: "Wayfarer App",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
});

const makeSetup = (options?: { readonly workspaceRoot?: string | null }) =>
  Effect.gen(function* () {
    const workspaceRoot =
      options?.workspaceRoot === undefined ? WORKSPACE_ROOT : options.workspaceRoot;
    const productsLayer = ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory));
    const skillsLayer = SkillStore.layer.pipe(
      Layer.provide(SkillsDatabase.layerMemory),
      Layer.provideMerge(productsLayer),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "moorage-skills-tools-test-" }).pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
        ),
      ),
    );
    const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
      name: "moorage-skills-tools-test",
    });
    const threadsLayer = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
        }),
      ),
    ).pipe(Layer.provide(baseLayer));
    const projectLayer = Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getById: (id) =>
            Effect.succeed(
              workspaceRoot !== null && id === TEST_PROJECT_ID
                ? Option.some(makeProject(workspaceRoot))
                : Option.none(),
            ),
        }),
      ),
    ).pipe(Layer.provide(baseLayer));
    const canonical = repositoryKey(REPOSITORY)!;
    const resolverLayer = Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        resolve: (cwd) =>
          Effect.succeed(
            cwd === WORKSPACE_ROOT
              ? {
                  canonicalKey: canonical,
                  locator: {
                    source: "git-remote",
                    remoteName: "origin",
                    remoteUrl: `https://${REPOSITORY}.git`,
                  },
                }
              : null,
          ),
      }),
    );

    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(SkillHandlers.layer).pipe(
        Layer.provideMerge(skillsLayer),
        Layer.provideMerge(projectLayer),
        Layer.provideMerge(resolverLayer),
        Layer.provideMerge(threadsLayer),
      ),
    );
    const toolkit = yield* MoorageSkillsToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof MoorageSkillsToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration", "skills"],
      callOptions?: { readonly outsideClient?: boolean },
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) =>
            chunk.at(-1)!.result as Tool.Success<(typeof MoorageSkillsToolkit.tools)[Name]>,
        ),
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          invocation(capabilities, callOptions),
        ),
        Effect.provideContext(built),
      );
    const products = yield* ProductStore.ProductStore.pipe(Effect.provideContext(built));
    const wayfarer = yield* products.addProduct({ name: "Wayfarer" });
    const wayfarerApp = yield* products.addProject({
      product: wayfarer.slug,
      repository: REPOSITORY,
    });
    const other = yield* products.addProduct({ name: "Other" });
    const otherApp = yield* products.addProject({
      product: other.slug,
      repository: "github.com/example/other-app",
    });
    const store = yield* SkillStore.SkillStore.pipe(Effect.provideContext(built));
    return { call, store, wayfarer, wayfarerApp, other, otherApp };
  });

describe("Skills tools", () => {
  it("expose only read and proposal tools, keeping bindings, scope, and retiring human-only", () => {
    assert.deepStrictEqual(Object.keys(MoorageSkillsToolkit.tools), [
      "skill_list",
      "skill_read",
      "skill_propose",
    ]);
  });

  it.effect(
    "list resolved project skills by default, all visible non-retired skills with all: true, and filter with query",
    () =>
      Effect.gen(function* () {
        const { call, store, wayfarer, wayfarerApp, otherApp } = yield* makeSetup();

        yield* store.create(
          {
            name: "shared-lint",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("shared-lint", "Lint repository"),
                executable: false,
              },
              { path: "scripts/lint.sh", text: "#!/bin/sh\necho lint\n", executable: true },
            ],
          },
          PERSON,
        );

        yield* store.create(
          {
            name: "shared-off",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("shared-off", "Disabled on app"),
                executable: false,
              },
            ],
          },
          PERSON,
        );
        yield* store.setBinding(
          {
            name: "shared-off",
            target: { kind: "project", slug: wayfarerApp.slug },
            mode: "off",
            pinnedRev: null,
          },
          PERSON,
        );

        const style = yield* store.create(
          {
            name: "wayfarer-style",
            scope: { kind: "product", slug: wayfarer.slug },
            files: [
              { path: "SKILL.md", text: skillMd("wayfarer-style", "Style v1"), executable: false },
            ],
          },
          PERSON,
        );
        yield* store.publish(
          {
            name: "wayfarer-style",
            expectedRevision: style.skill.revision,
            changes: [
              { path: "SKILL.md", text: skillMd("wayfarer-style", "Style v2"), executable: false },
            ],
          },
          PERSON,
        );
        yield* store.setBinding(
          {
            name: "wayfarer-style",
            target: { kind: "project", slug: wayfarerApp.slug },
            mode: "listed",
            pinnedRev: 1,
          },
          PERSON,
        );

        yield* store.create(
          {
            name: "app-deploy",
            scope: { kind: "project", slug: wayfarerApp.slug },
            initialMode: "on_request",
            files: [
              { path: "SKILL.md", text: skillMd("app-deploy", "Deploy app"), executable: false },
            ],
          },
          PERSON,
        );

        yield* store.create(
          {
            name: "other-only",
            scope: { kind: "project", slug: otherApp.slug },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("other-only", "Private to other"),
                executable: false,
              },
            ],
          },
          PERSON,
        );

        const retired = yield* store.create(
          {
            name: "legacy-retired",
            scope: { kind: "shared" },
            files: [
              { path: "SKILL.md", text: skillMd("legacy-retired", "Old"), executable: false },
            ],
          },
          PERSON,
        );
        yield* store.retire(
          { name: "legacy-retired", expectedRevision: retired.skill.revision },
          PERSON,
        );

        const active = yield* call("skill_list", {});
        assert.strictEqual(active.project, wayfarerApp.slug);
        assert.strictEqual(active.product, wayfarer.slug);
        assert.deepStrictEqual(
          active.skills.map((s) => ({
            name: s.name,
            mode: s.mode,
            effectiveRev: s.effectiveRev,
            headRev: s.headRev,
            stalePin: s.stalePin,
            hasScripts: s.hasScripts,
            description: s.description,
          })),
          [
            {
              name: "app-deploy",
              mode: "on_request",
              effectiveRev: 1,
              headRev: 1,
              stalePin: false,
              hasScripts: false,
              description: "Deploy app",
            },
            {
              name: "shared-lint",
              mode: "listed",
              effectiveRev: 1,
              headRev: 1,
              stalePin: false,
              hasScripts: true,
              description: "Lint repository",
            },
            {
              name: "wayfarer-style",
              mode: "listed",
              effectiveRev: 1,
              headRev: 2,
              stalePin: true,
              hasScripts: false,
              description: "Style v1",
            },
          ],
        );

        const filtered = yield* call("skill_list", { query: "lint" });
        assert.deepStrictEqual(
          filtered.skills.map((s) => s.name),
          ["shared-lint"],
        );

        const allVisible = yield* call("skill_list", { all: true });
        assert.deepStrictEqual(
          allVisible.skills.map((s) => ({
            name: s.name,
            mode: s.mode,
            effectiveRev: s.effectiveRev,
          })),
          [
            { name: "app-deploy", mode: "on_request", effectiveRev: 1 },
            { name: "shared-lint", mode: "listed", effectiveRev: 1 },
            { name: "shared-off", mode: "off", effectiveRev: null },
            { name: "wayfarer-style", mode: "listed", effectiveRev: 1 },
          ],
        );
      }),
  );

  it.effect(
    "falls back to __unregistered__ so everywhere shared skills resolve when the workspace is not registered",
    () =>
      Effect.gen(function* () {
        const { call, store, wayfarerApp } = yield* makeSetup({
          workspaceRoot: "/workspace/unregistered",
        });

        yield* store.create(
          {
            name: "shared-everywhere",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("shared-everywhere", "Available everywhere"),
                executable: false,
              },
            ],
          },
          PERSON,
        );
        yield* store.create(
          {
            name: "project-scoped",
            scope: { kind: "project", slug: wayfarerApp.slug },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("project-scoped", "Project only"),
                executable: false,
              },
            ],
          },
          PERSON,
        );

        const listed = yield* call("skill_list", {});
        assert.strictEqual(listed.project, null);
        assert.strictEqual(listed.product, null);
        assert.deepStrictEqual(
          listed.skills.map((s) => s.name),
          ["shared-everywhere"],
        );
      }),
  );

  it.effect(
    "read SKILL.md, bundled references and scripts by path, effective pinned rev, and explicit rev",
    () =>
      Effect.gen(function* () {
        const { call, store, wayfarerApp, otherApp } = yield* makeSetup();

        const created = yield* store.create(
          {
            name: "release-verify",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("release-verify", "Release v1", "", "Body v1."),
                executable: false,
              },
              {
                path: "references/checklist.md",
                text: "# Checklist\n- Tag release\n",
                executable: false,
              },
              {
                path: "scripts/check.sh",
                text: "#!/bin/sh\necho check-v1\n",
                executable: true,
              },
            ],
          },
          PERSON,
        );
        yield* store.publish(
          {
            name: "release-verify",
            expectedRevision: created.skill.revision,
            changes: [
              { path: "SKILL.md", replace: { old: "Body v1.", new: "Body v2." } },
              { path: "scripts/check.sh", text: "#!/bin/sh\necho check-v2\n", executable: true },
            ],
          },
          PERSON,
        );
        yield* store.setBinding(
          {
            name: "release-verify",
            target: { kind: "project", slug: wayfarerApp.slug },
            mode: "listed",
            pinnedRev: 1,
          },
          PERSON,
        );
        yield* store.create(
          {
            name: "other-secret",
            scope: { kind: "project", slug: otherApp.slug },
            files: [
              { path: "SKILL.md", text: skillMd("other-secret", "Hidden"), executable: false },
            ],
          },
          PERSON,
        );

        // Without rev or path -> returns effective pinned rev (1) and SKILL.md + file index.
        const effective = yield* call("skill_read", { name: "release-verify" });
        assert.isTrue("skillMd" in effective);
        if (!("skillMd" in effective)) return;
        assert.strictEqual(effective.rev, 1);
        assert.include(effective.skillMd, "Body v1.");
        assert.deepStrictEqual(effective.files, [
          { path: "SKILL.md", executable: false },
          { path: "references/checklist.md", executable: false },
          { path: "scripts/check.sh", executable: true },
        ]);

        // With path -> reads bundled reference & script directly at effective rev.
        const refFile = yield* call("skill_read", {
          name: "release-verify",
          path: "references/checklist.md",
        });
        assert.isTrue("text" in refFile);
        if (!("text" in refFile)) return;
        assert.strictEqual(refFile.rev, 1);
        assert.strictEqual(refFile.executable, false);
        assert.strictEqual(refFile.text, "# Checklist\n- Tag release\n");

        const scriptV1 = yield* call("skill_read", {
          name: "release-verify",
          path: "scripts/check.sh",
        });
        assert.isTrue("text" in scriptV1);
        if (!("text" in scriptV1)) return;
        assert.strictEqual(scriptV1.rev, 1);
        assert.strictEqual(scriptV1.executable, true);
        assert.include(scriptV1.text, "check-v1");

        // With explicit rev: 2 -> reads head revision and its updated script.
        const rev2 = yield* call("skill_read", { name: "release-verify", rev: 2 });
        assert.isTrue("skillMd" in rev2);
        if (!("skillMd" in rev2)) return;
        assert.strictEqual(rev2.rev, 2);
        assert.include(rev2.skillMd, "Body v2.");

        const scriptV2 = yield* call("skill_read", {
          name: "release-verify",
          rev: 2,
          path: "scripts/check.sh",
        });
        assert.isTrue("text" in scriptV2);
        if (!("text" in scriptV2)) return;
        assert.include(scriptV2.text, "check-v2");

        // Rejects traversal paths, missing files, and skills scoped to another project.
        const traversal = yield* call("skill_read", {
          name: "release-verify",
          path: "../outside.txt",
        }).pipe(Effect.flip);
        assert.deepInclude(traversal, {
          _tag: "MoorageSkillInvalidBundleError",
          reason: "invalid-path",
        });

        const missingFile = yield* call("skill_read", {
          name: "release-verify",
          path: "references/missing.md",
        }).pipe(Effect.flip);
        assert.deepInclude(missingFile, {
          _tag: "MoorageSkillInvalidBundleError",
          reason: "file-not-found",
        });

        const invisible = yield* call("skill_read", { name: "other-secret" }).pipe(Effect.flip);
        assert.strictEqual(invisible._tag, "MoorageSkillNotFoundError");
      }),
  );

  it.effect(
    "propose new skills and edits with exact-match replace, stamping thread actor and keeping proposals pending",
    () =>
      Effect.gen(function* () {
        const { call, store, wayfarer, wayfarerApp } = yield* makeSetup();

        const expectedActor: MoorageWorkActor = {
          type: "agent",
          name: "codex in “Fix skills”",
          client: "codex",
          thread: { environmentId: HOME, threadId: THREAD },
        };

        // 1. Propose a brand-new project skill -> lands pending, NOT published.
        const proposedNew = yield* call("skill_propose", {
          name: "qa-smoke",
          scope: { kind: "project", slug: wayfarerApp.slug },
          changes: [
            {
              path: "SKILL.md",
              text: skillMd("qa-smoke", "Run smoke checks", "", "Check login and checkout."),
            },
            { path: "references/endpoints.md", text: "/health\n/ready\n" },
          ],
          note: "Initial QA checklist",
        });
        assert.strictEqual(proposedNew.status, "pending");
        if (proposedNew.status !== "pending") return;
        assert.strictEqual(proposedNew.skillName, "qa-smoke");
        assert.strictEqual(proposedNew.hasScripts, false);
        assert.strictEqual(proposedNew.touchesAllowedTools, false);

        // Not published into active skills yet.
        assert.strictEqual((yield* store.list()).skills.length, 0);
        const pendingNew = (yield* store.listProposals({ name: "qa-smoke" })).proposals[0]!;
        assert.strictEqual(pendingNew.status, "pending");
        assert.strictEqual(pendingNew.isNew, true);
        assert.deepStrictEqual(pendingNew.actor, expectedActor);

        // 2. Propose edits against an existing Shared skill using replace + scripts/ + allowed-tools.
        yield* store.create(
          {
            name: "shared-deploy",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("shared-deploy", "Deploy safely", "", "Run tests before deploy."),
                executable: false,
              },
              { path: "references/old.md", text: "Outdated\n", executable: false },
            ],
          },
          PERSON,
        );
        const proposedShared = yield* call("skill_propose", {
          name: "shared-deploy",
          baseRevision: 1,
          changes: [
            {
              path: "SKILL.md",
              replace: {
                old: "description: Deploy safely\n---",
                new: "description: Deploy safely\nallowed-tools: Bash(git *)\n---",
              },
            },
            { path: "scripts/verify.sh", text: "#!/bin/sh\necho ok\n", executable: true },
            { path: "references/old.md", delete: true },
          ],
          note: "Add verification script and drop stale reference",
        });
        assert.strictEqual(proposedShared.status, "pending");
        if (proposedShared.status !== "pending") return;
        assert.strictEqual(proposedShared.hasScripts, true);
        assert.strictEqual(proposedShared.touchesAllowedTools, true);

        // Live shared skill stays unchanged at headRev 1.
        const sharedDetail = yield* store.get("shared-deploy");
        assert.strictEqual(sharedDetail.skill.headRev, 1);
        assert.strictEqual(sharedDetail.skill.hasScripts, false);
        const sharedProposal = sharedDetail.proposals.find(
          (p) => p.id === proposedShared.proposalId,
        )!;
        assert.strictEqual(sharedProposal.status, "pending");
        assert.deepStrictEqual(sharedProposal.actor, expectedActor);
        assert.deepStrictEqual(
          sharedProposal.files.map((f) => f.path),
          ["SKILL.md", "scripts/verify.sh"],
        );

        // 3. Product-scoped skill proposal also lands pending, and stale baseRevision conflicts.
        const prodSkill = yield* store.create(
          {
            name: "wayfarer-release",
            scope: { kind: "product", slug: wayfarer.slug },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("wayfarer-release", "Release v1", "", "Step one."),
                executable: false,
              },
            ],
          },
          PERSON,
        );
        yield* store.publish(
          {
            name: "wayfarer-release",
            expectedRevision: prodSkill.skill.revision,
            changes: [{ path: "SKILL.md", replace: { old: "Step one.", new: "Step two." } }],
          },
          PERSON,
        );

        const conflict = yield* call("skill_propose", {
          name: "wayfarer-release",
          baseRevision: 1,
          changes: [{ path: "SKILL.md", replace: { old: "Step two.", new: "Step three." } }],
        }).pipe(Effect.flip);
        assert.deepInclude(conflict, {
          _tag: "MoorageSkillRevisionConflictError",
          expectedRevision: 1,
          actualRevision: 2,
        });

        const proposedProduct = yield* call("skill_propose", {
          name: "wayfarer-release",
          baseRevision: 2,
          changes: [{ path: "SKILL.md", replace: { old: "Step two.", new: "Step three." } }],
          note: "Update release step",
        });
        assert.strictEqual(proposedProduct.status, "pending");
        assert.strictEqual((yield* store.get("wayfarer-release")).skill.headRev, 2);
      }),
  );

  it.effect("refuses calls without the skills capability or without a thread scope", () =>
    Effect.gen(function* () {
      const { call, store } = yield* makeSetup();

      const missingCap = yield* call(
        "skill_propose",
        {
          name: "unauthorized-skill",
          changes: [{ path: "SKILL.md", text: skillMd("unauthorized-skill", "Nope") }],
        },
        ["orchestration"],
      ).pipe(Effect.flip);
      assert.strictEqual(missingCap._tag, "McpCapabilityUnavailableError");
      assert.deepStrictEqual((yield* store.listProposals()).proposals, []);

      const outsideClient = yield* call("skill_list", {}, ["orchestration", "skills"], {
        outsideClient: true,
      }).pipe(Effect.flip);
      assert.deepInclude(outsideClient, {
        _tag: "OrchestratorMcpFailure",
        code: "thread_credential_required",
      });
    }),
  );
});
