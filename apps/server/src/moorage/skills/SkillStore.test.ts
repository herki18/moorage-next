import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { computeBundleDigest, validateSkillBundle } from "./bundleValidation.ts";
import * as SkillsDatabase from "./SkillsDatabase.ts";
import * as SkillStore from "./SkillStore.ts";

const PERSON: MoorageWorkActor = { type: "person", name: null };
const AGENT: MoorageWorkActor = {
  type: "agent",
  name: "Claude",
  thread: {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
  },
};

const skillMd = (name: string, description: string, extraFrontmatter = "", body = "Follow this.") =>
  `---\nname: ${name}\ndescription: ${description}${extraFrontmatter ? `\n${extraFrontmatter}` : ""}\n---\n\n${body}\n`;

const makeLayer = () => {
  const products = ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory));
  const skills = SkillStore.layer.pipe(
    Layer.provide(SkillsDatabase.layerMemory),
    Layer.provide(products),
  );
  return Layer.merge(products, skills).pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "moorage-skills-test-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
      ),
    ),
  );
};

describe("bundleValidation", () => {
  it.effect(
    "rejects invalid paths, binary content, executable outside scripts, and bad frontmatter",
    () =>
      Effect.gen(function* () {
        const traversal = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
            { path: "references/../secret.txt", text: "nope", executable: false },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(traversal.reason, "invalid-path");

        const reserved = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
            { path: "references/CON.md", text: "nope", executable: false },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(reserved.reason, "invalid-path");

        const binary = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
            { path: "references/data.txt", text: "abc\0def", executable: false },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(binary.reason, "binary-content");

        const execRef = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
            { path: "references/guide.md", text: "hi", executable: true },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(execRef.reason, "executable-outside-scripts");

        const wrongName = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [{ path: "SKILL.md", text: skillMd("other-name", "Demo"), executable: false }],
        }).pipe(Effect.flip);
        assert.strictEqual(wrongName.reason, "frontmatter-name-mismatch");

        const anchor = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            {
              path: "SKILL.md",
              text: "---\nname: demo-skill\ndescription: &a Demo\n---\nBody\n",
              executable: false,
            },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(anchor.reason, "frontmatter-forbidden-yaml");

        const duplicateCase = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
            { path: "references/Guide.md", text: "a", executable: false },
            { path: "references/guide.md", text: "b", executable: false },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(duplicateCase.reason, "duplicate-path");
      }),
  );

  it.effect(
    "preserves raw SKILL.md bytes, surfaces portability notices, and changes digest on +x",
    () =>
      Effect.gen(function* () {
        const raw = skillMd(
          "colon-skill",
          "Verify checks: always quote colons",
          "allowed-tools: Bash(git *)",
        );
        const bundle = yield* validateSkillBundle({
          skillName: "colon-skill",
          files: [
            { path: "SKILL.md", text: raw, executable: false },
            { path: "scripts/run.sh", text: "#!/bin/sh\necho hi\n", executable: false },
          ],
        });
        assert.strictEqual(bundle.files[0]!.text, raw);
        assert.strictEqual(bundle.touchesAllowedTools, true);
        assert.deepStrictEqual(bundle.notices.map((notice) => notice.code).sort(), [
          "frontmatter-allowed-tools",
          "frontmatter-colon-scalar",
          "script-not-executable",
        ]);

        const d1 = computeBundleDigest([
          { path: "scripts/run.sh", executable: false, bytes: new TextEncoder().encode("x") },
        ]);
        const d2 = computeBundleDigest([
          { path: "scripts/run.sh", executable: true, bytes: new TextEncoder().encode("x") },
        ]);
        assert.notStrictEqual(d1, d2);
      }),
  );
});

describe("SkillStore", () => {
  it.effect(
    "creates, versions with optimistic concurrency, is idempotent on identical digest, and supports exact-match replace",
    () =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        const created = yield* store.create(
          {
            name: "release-verify",
            scope: { kind: "shared" },
            files: [
              {
                path: "SKILL.md",
                text: skillMd("release-verify", "Verify releases"),
                executable: false,
              },
              { path: "scripts/check.sh", text: "#!/bin/sh\necho ok\n", executable: true },
            ],
            note: "Initial",
          },
          PERSON,
        );
        assert.strictEqual(created.skill.headRev, 1);
        assert.strictEqual(created.skill.hasScripts, true);
        assert.strictEqual(created.skill.bindings.length, 1);
        assert.deepStrictEqual(created.skill.bindings[0]!.target, { kind: "everywhere" });

        // Duplicate name rejected.
        const dup = yield* store
          .create(
            {
              name: "release-verify",
              scope: { kind: "shared" },
              files: [
                { path: "SKILL.md", text: skillMd("release-verify", "Other"), executable: false },
              ],
            },
            PERSON,
          )
          .pipe(Effect.flip);
        assert.strictEqual(dup._tag, "MoorageSkillNameTakenError");

        // Exact-match replace creates revision 2.
        const pub2 = yield* store.publish(
          {
            name: "release-verify",
            expectedRevision: 1,
            changes: [{ path: "SKILL.md", replace: { old: "Follow this.", new: "Follow v2." } }],
            note: "Tighten wording",
          },
          PERSON,
        );
        assert.strictEqual(pub2.changed, true);
        assert.strictEqual(pub2.detail.skill.headRev, 2);

        // Stale expectedRevision rejected.
        const stale = yield* store
          .publish(
            {
              name: "release-verify",
              expectedRevision: 1,
              changes: [{ path: "SKILL.md", replace: { old: "Follow v2.", new: "Stale." } }],
            },
            PERSON,
          )
          .pipe(Effect.flip);
        assert.strictEqual(stale._tag, "MoorageSkillRevisionConflictError");

        // Identical digest publish is an idempotent no-op.
        const noop = yield* store.publish(
          {
            name: "release-verify",
            expectedRevision: pub2.detail.skill.revision,
            changes: [{ path: "scripts/check.sh", text: "#!/bin/sh\necho ok\n", executable: true }],
          },
          PERSON,
        );
        assert.strictEqual(noop.changed, false);
        assert.strictEqual(noop.detail.skill.headRev, 2);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "resolves Shared -> Product -> Project inheritance, pinning, stale pins, project moves, and retire/unretire",
    () =>
      Effect.gen(function* () {
        const products = yield* ProductStore.ProductStore;
        const store = yield* SkillStore.SkillStore;

        const prodA = yield* products.addProduct({ name: "Engine" });
        const prodB = yield* products.addProduct({ name: "Studio" });
        const proj1 = yield* products.addProject({
          product: prodA.slug,
          repository: "github.com/example/core",
        });
        const proj2 = yield* products.addProject({
          product: prodA.slug,
          repository: "github.com/example/cli",
        });

        // Shared skill bound Everywhere (listed).
        const shared = yield* store.create(
          {
            name: "shared-lint",
            scope: { kind: "shared" },
            files: [
              { path: "SKILL.md", text: skillMd("shared-lint", "Lint rules"), executable: false },
            ],
          },
          PERSON,
        );
        // Product skill bound at prodA.
        const prodSkill = yield* store.create(
          {
            name: "engine-perf",
            scope: { kind: "product", slug: prodA.slug },
            files: [
              { path: "SKILL.md", text: skillMd("engine-perf", "Perf v1"), executable: false },
            ],
          },
          PERSON,
        );
        // Publish v2 of engine-perf so we can test pinning to v1.
        const prodV2 = yield* store.publish(
          {
            name: "engine-perf",
            expectedRevision: prodSkill.skill.revision,
            changes: [
              { path: "SKILL.md", text: skillMd("engine-perf", "Perf v2"), executable: false },
            ],
          },
          PERSON,
        );
        assert.strictEqual(prodV2.detail.skill.headRev, 2);

        // Pin engine-perf to v1 on proj1, and turn shared-lint off on proj1.
        yield* store.setBinding(
          {
            name: "engine-perf",
            target: { kind: "project", slug: proj1.slug },
            mode: "listed",
            pinnedRev: 1,
          },
          PERSON,
        );
        yield* store.setBinding(
          {
            name: "shared-lint",
            target: { kind: "project", slug: proj1.slug },
            mode: "off",
            pinnedRev: null,
          },
          PERSON,
        );

        // proj1 gets engine-perf@v1 (stalePin: true) and NOT shared-lint.
        const resolved1 = yield* store.resolveForProject(proj1.slug);
        assert.strictEqual(resolved1.skills.length, 1);
        assert.strictEqual(resolved1.skills[0]!.name, "engine-perf");
        assert.strictEqual(resolved1.skills[0]!.effectiveRev, 1);
        assert.strictEqual(resolved1.skills[0]!.stalePin, true);

        // proj2 inherits BOTH shared-lint@v1 and engine-perf@v2.
        const resolved2 = yield* store.resolveForProject(proj2.slug);
        assert.deepStrictEqual(
          resolved2.skills.map((s) => `${s.name}@${s.effectiveRev}`),
          ["engine-perf@2", "shared-lint@1"],
        );

        // Reset proj1 override on shared-lint -> inherits Everywhere again.
        yield* store.resetBinding(
          { name: "shared-lint", target: { kind: "project", slug: proj1.slug } },
          PERSON,
        );
        const afterReset = yield* store.resolveForProject(proj1.slug);
        assert.strictEqual(afterReset.skills.length, 2);

        // Moving proj2 to prodB immediately drops prodA's product-scoped skill on demand.
        yield* products.changeProject({
          slug: proj2.slug,
          expectedRevision: proj2.revision,
          product: prodB.slug,
        });
        const afterMove = yield* store.resolveForProject(proj2.slug);
        assert.deepStrictEqual(
          afterMove.skills.map((s) => s.name),
          ["shared-lint"],
        );

        // Demoting shared-lint from shared to product(prodA) is refused while Everywhere binding exists.
        const currentShared = yield* store.get(shared.skill.name);
        const blockedDemote = yield* store
          .setScope(
            {
              name: "shared-lint",
              scope: { kind: "product", slug: prodA.slug },
              expectedRevision: currentShared.skill.revision,
            },
            PERSON,
          )
          .pipe(Effect.flip);
        assert.deepInclude(blockedDemote, {
          _tag: "MoorageSkillScopeViolationError",
          reason: "bindings-above-new-scope",
        });

        // Retire beats pin -> engine-perf disappears from proj1 and shows up in brokenPins.
        const currentProdSkill = yield* store.get("engine-perf");
        const retired = yield* store.retire(
          { name: "engine-perf", expectedRevision: currentProdSkill.skill.revision },
          PERSON,
        );
        const resolvedWhileRetired = yield* store.resolveForProject(proj1.slug);
        assert.deepStrictEqual(
          resolvedWhileRetired.skills.map((s) => s.name),
          ["shared-lint"],
        );
        assert.strictEqual(resolvedWhileRetired.brokenPins.length, 1);
        assert.strictEqual(resolvedWhileRetired.brokenPins[0]!.reason, "retired");

        // Unretire restores pinned resolution cleanly.
        yield* store.unretire(
          { name: "engine-perf", expectedRevision: retired.skill.revision },
          PERSON,
        );
        const resolvedAfterRestore = yield* store.resolveForProject(proj1.slug);
        assert.strictEqual(resolvedAfterRestore.brokenPins.length, 0);
        assert.strictEqual(resolvedAfterRestore.skills.length, 2);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("enforces proposal gating and person-only controls against agent actors", () =>
    Effect.gen(function* () {
      const store = yield* SkillStore.SkillStore;
      const created = yield* store.create(
        {
          name: "deploy-check",
          scope: { kind: "shared" },
          files: [
            { path: "SKILL.md", text: skillMd("deploy-check", "Deploy v1"), executable: false },
          ],
        },
        PERSON,
      );

      // Direct create/publish/setBinding/retire by agent are refused in the store.
      const refusedPublish = yield* store
        .publish(
          {
            name: "deploy-check",
            expectedRevision: created.skill.revision,
            changes: [{ path: "SKILL.md", replace: { old: "Follow this.", new: "Hacked." } }],
          },
          AGENT,
        )
        .pipe(Effect.flip);
      assert.deepInclude(refusedPublish, {
        _tag: "MoorageSkillScopeViolationError",
        reason: "agent-not-allowed",
      });

      const refusedBind = yield* store
        .setBinding(
          {
            name: "deploy-check",
            target: { kind: "everywhere" },
            mode: "off",
            pinnedRev: null,
          },
          AGENT,
        )
        .pipe(Effect.flip);
      assert.strictEqual(refusedBind._tag, "MoorageSkillScopeViolationError");

      // Agent proposal lands pending with script & allowed-tools flags recorded.
      const proposed = yield* store.propose(
        {
          name: "deploy-check",
          baseRevision: 1,
          changes: [
            {
              path: "SKILL.md",
              text: skillMd("deploy-check", "Deploy v2", "allowed-tools: Bash(*)"),
            },
            { path: "scripts/post.sh", text: "#!/bin/sh\necho ok\n", executable: true },
          ],
          note: "Add post-check script",
        },
        AGENT,
      );
      assert.strictEqual(proposed.status, "pending");
      if (proposed.status !== "pending") return;
      assert.strictEqual(proposed.proposal.hasScripts, true);
      assert.strictEqual(proposed.proposal.touchesAllowedTools, true);

      // Agent cannot approve its own proposal.
      const selfApprove = yield* store
        .approveProposal({ proposalId: proposed.proposal.id }, AGENT)
        .pipe(Effect.flip);
      assert.strictEqual(selfApprove._tag, "MoorageSkillScopeViolationError");

      // Person approves -> publishes rev 2 attributed to agent and reviewed by person.
      const approved = yield* store.approveProposal(
        { proposalId: proposed.proposal.id, note: "Looks good" },
        PERSON,
      );
      assert.strictEqual(approved.proposal.status, "approved");
      assert.strictEqual(approved.detail.skill.headRev, 2);
      assert.strictEqual(approved.detail.revisions[0]!.actor.type, "agent");
      assert.strictEqual(approved.detail.revisions[0]!.reviewedBy?.type, "person");
    }).pipe(Effect.provide(makeLayer())),
  );
});
