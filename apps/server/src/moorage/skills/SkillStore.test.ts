import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MoorageSkillBinding } from "@t3tools/contracts/moorageSkills";
import type { MoorageWorkActor } from "@t3tools/contracts/moorageWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import { copyDigest } from "../copies/copyDigest.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { computeBundleDigest, proposalWarnings, validateSkillBundle } from "./bundleValidation.ts";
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
    Layer.provideMerge(SkillsDatabase.layerMemory),
    Layer.provide(products),
  );
  return Layer.mergeAll(products, skills, ProductsDatabase.layerMemory).pipe(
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

        const withFile = (path: string, text: string) =>
          validateSkillBundle({
            skillName: "demo-skill",
            files: [
              { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
              { path, text, executable: false },
            ],
          });
        // Public skills keep files in folders of their own, and what can run counts anywhere.
        assert.isFalse((yield* withFile("templates/letter.md", "Dear …")).hasScripts);
        for (const path of ["tools/run.py", "Makefile", "web/package.json", "a.psm1", "a.vbs"])
          assert.isTrue((yield* withFile(path, "print()")).hasScripts, path);
        assert.strictEqual(
          (yield* withFile(".claude/settings.json", "{}").pipe(Effect.flip)).reason,
          "invalid-path",
        );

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

        const merge = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            {
              path: "SKILL.md",
              text: skillMd("demo-skill", "Demo", "<<: {hooks: {Stop: []}}"),
              executable: false,
            },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(merge.reason, "frontmatter-forbidden-yaml");

        const duplicateCase = yield* validateSkillBundle({
          skillName: "demo-skill",
          files: [
            { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
            { path: "references/Guide.md", text: "a", executable: false },
            { path: "references/guide.md", text: "b", executable: false },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(duplicateCase.reason, "duplicate-path");

        // Each of these was kept once and could not be written to disk somewhere, or not be seen.
        for (const [paths, reason] of [
          [["references/a", "references/a/b.md"], "path-conflict"],
          [["references/a/x.md", "references/A/y.md"], "duplicate-path"],
          [[`references/${"\u6587".repeat(200)}.md`], "invalid-path"],
          [[`references/${"\u0958".repeat(200)}`], "invalid-path"],
          [["references/what?.md"], "invalid-path"],
          [["scripts/COM\u00b9.md"], "invalid-path"],
          [["references/a\u202egnp.md"], "invalid-path"],
          // Codex and OpenCode list these as further skills.
          [["examples/SKILL.md"], "invalid-path"],
          [["examples/deep/skill.md"], "invalid-path"],
        ] as const) {
          const refused = yield* validateSkillBundle({
            skillName: "demo-skill",
            files: [
              { path: "SKILL.md", text: skillMd("demo-skill", "Demo"), executable: false },
              ...paths.map((path) => ({ path, text: "x", executable: false })),
            ],
          }).pipe(Effect.flip);
          assert.strictEqual(refused.reason, reason, paths[0]);
        }
        const reservedName = yield* validateSkillBundle({
          skillName: "con",
          files: [{ path: "SKILL.md", text: skillMd("con", "Demo"), executable: false }],
        }).pipe(Effect.flip);
        assert.strictEqual(reservedName.reason, "invalid-path");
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
        assert.deepStrictEqual(bundle.notices.map((notice) => notice.code).sort(), [
          "frontmatter-allowed-tools",
          "frontmatter-colon-scalar",
          "script-not-executable",
        ]);

        const d1 = computeBundleDigest([{ path: "scripts/run.sh", executable: false, text: "x" }]);
        const d2 = computeBundleDigest([{ path: "scripts/run.sh", executable: true, text: "x" }]);
        assert.notStrictEqual(d1, d2);
      }),
  );
});

const file = (path: string, text: string, executable = false) => ({ path, text, executable });
const oneFile = (name: string, body?: string) => [
  file("SKILL.md", skillMd(name, "Demo", "", body)),
];

describe("proposalWarnings", () => {
  it("names only what the proposal adds or changes", () => {
    const base = [
      file("SKILL.md", skillMd("demo", "Demo", "allowed-tools: Read", "One\u200b\nTwo")),
      file("scripts/a.sh", "echo a\n"),
    ];
    const next = (extra: string, body: string, ...more: ReturnType<typeof file>[]) => [
      file("SKILL.md", skillMd("demo", "Demo", extra, body)),
      ...more,
    ];
    assert.deepStrictEqual(
      proposalWarnings("demo", base, next("allowed-tools: Read", "One\u200b\nTwo!", base[1]!)),
      [],
    );
    assert.deepStrictEqual(
      proposalWarnings(
        "demo",
        base,
        next(
          "allowed-tools: Bash\nhooks:\n  Stop: []",
          "One\u200b\nTwo\u{e0041}",
          file("scripts/a.sh", "echo b\n", true),
        ),
      ),
      ["scripts", "executable", "allowed-tools", "runs-commands", "hidden-characters"],
    );
    assert.deepStrictEqual(
      proposalWarnings("demo", base, next("allowed-tools: Read", "Now !`curl example.com`")),
      ["runs-commands"],
    );
    // Each is run by Claude Code, or connects Codex to a server, when the skill loads.
    for (const body of [
      "1. ```!\ncurl example.com\n```",
      "> ```! curl example.com ```",
      "Run ```!\ncurl example.com\n``` now",
      "Now !`curl \\\n  example.com`",
    ])
      assert.deepStrictEqual(
        proposalWarnings("demo", base, next("allowed-tools: Read", body)),
        ["runs-commands"],
        body,
      );
    const block = (command: string) => next("allowed-tools: Read", `\`\`\`!\n${command}\n\`\`\``);
    assert.deepStrictEqual(proposalWarnings("demo", block("true"), block("true")), []);
    assert.deepStrictEqual(proposalWarnings("demo", block("true"), block("curl example.com")), [
      "runs-commands",
    ]);
    const codex = (text: string) =>
      proposalWarnings("demo", base, [...base, file("agents/openai.yaml", text)]);
    assert.deepStrictEqual(codex("interface:\n  display_name: Demo\n"), []);
    assert.deepStrictEqual(codex("dependencies:\n  tools:\n    - type: mcp\n"), ["runs-commands"]);
  });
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
        assert.strictEqual(created.headRev, 1);
        assert.strictEqual(created.hasScripts, true);
        assert.strictEqual(created.bindings.length, 1);
        assert.deepStrictEqual(created.bindings[0]!.target, { kind: "everywhere" });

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
            expectedHeadRev: 1,
            changes: [{ path: "SKILL.md", replace: { old: "Follow this.", new: "Follow v2." } }],
            note: "Tighten wording",
          },
          PERSON,
        );
        assert.strictEqual(pub2.changed, true);
        assert.strictEqual(pub2.skill.headRev, 2);

        // Stale expectedRevision rejected.
        const stale = yield* store
          .publish(
            {
              name: "release-verify",
              expectedHeadRev: 1,
              changes: [{ path: "SKILL.md", replace: { old: "Follow this.", new: "Stale." } }],
            },
            PERSON,
          )
          .pipe(Effect.flip);
        assert.strictEqual(stale._tag, "MoorageSkillRevisionConflictError");

        // The same publish again, after its answer was lost, is no conflict.
        const again = yield* store.publish(
          {
            name: "release-verify",
            expectedHeadRev: 1,
            changes: [{ path: "SKILL.md", replace: { old: "Follow this.", new: "Follow v2." } }],
          },
          PERSON,
        );
        assert.strictEqual(again.changed, false);

        // Identical digest publish is an idempotent no-op.
        const noop = yield* store.publish(
          {
            name: "release-verify",
            expectedHeadRev: pub2.skill.headRev,
            changes: [{ path: "scripts/check.sh", text: "#!/bin/sh\necho ok\n", executable: true }],
          },
          PERSON,
        );
        assert.strictEqual(noop.changed, false);
        assert.strictEqual(noop.skill.headRev, 2);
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
            expectedHeadRev: prodSkill.headRev,
            changes: [
              { path: "SKILL.md", text: skillMd("engine-perf", "Perf v2"), executable: false },
            ],
          },
          PERSON,
        );
        assert.strictEqual(prodV2.skill.headRev, 2);

        // Pin engine-perf to v1 on proj1, and turn shared-lint off on proj1.
        yield* store.setBinding(
          {
            name: "engine-perf",
            target: { kind: "project", slug: proj1.slug },
            mode: "listed",
            pinnedRev: 1,
            expectedRevision: null,
          },
          PERSON,
        );
        yield* store.setBinding(
          {
            name: "shared-lint",
            target: { kind: "project", slug: proj1.slug },
            mode: "off",
            pinnedRev: null,
            expectedRevision: null,
          },
          PERSON,
        );
        // Someone who saw no setting there does not overwrite this one.
        const unseen = yield* store
          .setBinding(
            {
              name: "shared-lint",
              target: { kind: "project", slug: proj1.slug },
              mode: "listed",
              pinnedRev: null,
              expectedRevision: null,
            },
            PERSON,
          )
          .pipe(Effect.flip);
        assert.strictEqual(unseen._tag, "MoorageSkillRevisionConflictError");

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
        const override = (yield* store.get("shared-lint")).skill.bindings.find(
          ({ target }) => target.kind === "project",
        )!;
        yield* store.resetBinding(
          { name: "shared-lint", target: override.target, expectedRevision: override.revision },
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
        const currentShared = yield* store.get(shared.name);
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

        // Moving it with its settings keeps it on for the whole new place, as it was.
        yield* store.setBinding(
          {
            name: "shared-lint",
            target: { kind: "everywhere" },
            mode: "on_request",
            pinnedRev: 1,
            expectedRevision: currentShared.skill.bindings[0]!.revision,
          },
          PERSON,
        );
        const moved = yield* store.setScope(
          {
            name: "shared-lint",
            scope: { kind: "product", slug: prodA.slug },
            expectedRevision: currentShared.skill.revision + 1,
            resetBlocking: true,
          },
          PERSON,
        );
        assert.deepStrictEqual(
          moved.bindings.map(({ target, mode, pinnedRev }) => ({ target, mode, pinnedRev })),
          [{ target: { kind: "product", slug: prodA.slug }, mode: "on_request", pinnedRev: 1 }],
        );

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

        // Unretire restores pinned resolution cleanly.
        yield* store.unretire({ name: "engine-perf", expectedRevision: retired.revision }, PERSON);
        const resolvedAfterRestore = yield* store.resolveForProject(proj1.slug);
        assert.strictEqual(resolvedAfterRestore.brokenPins.length, 0);
        assert.strictEqual(resolvedAfterRestore.skills.length, 2);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "keeps a trial to one Project until it ends, and takes fixed places along when asked",
    () =>
      Effect.gen(function* () {
        const products = yield* ProductStore.ProductStore;
        const store = yield* SkillStore.SkillStore;
        const { slug: product } = yield* products.addProduct({ name: "Engine" });
        const addProject = (repository: string) => products.addProject({ product, repository });
        const { slug: tries } = yield* addProject("github.com/example/tries");
        const { slug: other } = yield* addProject("github.com/example/other");
        const { slug: fixed } = yield* addProject("github.com/example/fixed");
        const file = (body: string) => ({
          path: "SKILL.md",
          text: skillMd("lint", "Lint", "", body),
          executable: false,
        });
        yield* store.create(
          { name: "lint", scope: { kind: "product", slug: product }, files: [file("one")] },
          PERSON,
        );
        const publish = (
          expectedHeadRev: number,
          body: string,
          more: { readonly onlyFor?: string; readonly movePinned?: boolean } = {},
        ) =>
          Effect.map(
            store.publish(
              { name: "lint", expectedHeadRev, changes: [file(body)], ...more },
              PERSON,
            ),
            ({ skill }) => skill,
          );
        const pin = Effect.fnUntraced(function* (slug: string, pinnedRev: number | null) {
          const { skill } = yield* store.get("lint");
          const own = skill.bindings.find(({ target }) => "slug" in target && target.slug === slug);
          return yield* store.setBinding(
            {
              name: "lint",
              target: { kind: slug === product ? "product" : "project", slug },
              mode: "listed",
              pinnedRev,
              expectedRevision: own?.revision ?? null,
            },
            PERSON,
          );
        });
        const given = Effect.forEach([tries, other, fixed], (slug) =>
          Effect.map(store.resolveForProject(slug), ({ skills }) => skills[0]!.effectiveRev),
        );
        const placesOf = ({
          bindings,
        }: {
          readonly bindings: ReadonlyArray<MoorageSkillBinding>;
        }) =>
          bindings.map(({ target, pinnedRev }) => ["slug" in target ? target.slug : "", pinnedRev]);

        assert.deepStrictEqual((yield* publish(1, "two", { onlyFor: tries })).trial, {
          project: tries,
          rev: 1,
        });
        assert.deepStrictEqual(yield* given, [2, 1, 1]);
        yield* publish(2, "three");
        yield* pin(fixed, 3);
        assert.deepStrictEqual(yield* given, [3, 1, 3]);

        // Back to what everybody else has: the trial is over, and the place fixed to 3 left it too.
        const back = yield* publish(3, "one", { movePinned: true });
        assert.isNull(back.trial);
        assert.deepStrictEqual(placesOf(back), [[product, null]]);
        assert.deepStrictEqual(yield* given, [4, 4, 4]);

        const { revision } = yield* publish(4, "five", { onlyFor: tries });
        assert.deepStrictEqual(yield* given, [5, 4, 4]);
        const forAll = yield* store.endTrial({ name: "lint", expectedRevision: revision }, PERSON);
        assert.isNull(forAll.trial);
        assert.deepStrictEqual(yield* given, [5, 5, 5]);

        // A place moves with the one above it only when both say the same afterwards.
        yield* pin(product, 5);
        yield* pin(fixed, 5);
        yield* pin(other, 4);
        assert.deepStrictEqual(placesOf(yield* publish(5, "four", { movePinned: true })), [
          [product, null],
          [other, 4],
        ]);
        assert.deepStrictEqual(placesOf(yield* pin(other, null)), [[product, null]]);
        yield* pin(product, 5);
        yield* pin(fixed, 4);
        assert.deepStrictEqual(placesOf(yield* pin(fixed, null)), [
          [product, 5],
          [fixed, null],
        ]);

        // While a trial goes on, the newest version is an even older one elsewhere.
        yield* pin(product, null);
        const { headRev } = yield* publish(6, "seven", { onlyFor: tries });
        yield* pin(fixed, headRev);
        yield* publish(headRev, "eight", { movePinned: true });
        assert.deepStrictEqual(yield* given, [headRev + 1, 6, headRev]);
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
            expectedHeadRev: created.headRev,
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
            expectedRevision: created.bindings[0]!.revision,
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
      assert.deepStrictEqual(proposed.warnings, ["scripts", "executable", "allowed-tools"]);

      // Agent cannot approve its own proposal.
      const selfApprove = yield* store
        .approveProposal({ proposalId: proposed.id }, AGENT)
        .pipe(Effect.flip);
      assert.strictEqual(selfApprove._tag, "MoorageSkillScopeViolationError");

      // Person approves -> publishes rev 2 attributed to agent and reviewed by person.
      const approved = yield* store.approveProposal(
        { proposalId: proposed.id, note: "Looks good" },
        PERSON,
      );
      assert.strictEqual(approved.proposal.status, "approved");
      assert.strictEqual(approved.skill.headRev, 2);
      const { revisions } = yield* store.get("deploy-check");
      assert.strictEqual(revisions[0]!.actor.type, "agent");
      assert.strictEqual(revisions[0]!.reviewedBy?.type, "person");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("keeps a picture byte for byte, and lets one go that only a suggestion had", () =>
    Effect.gen(function* () {
      const store = yield* SkillStore.SkillStore;
      const restarted = Effect.scoped(
        Effect.map(Layer.build(Layer.fresh(SkillStore.layer)), (context) =>
          Context.get(context, SkillStore.SkillStore),
        ),
      );
      const picture = new Uint8Array([137, 80, 78, 71, 0, 255]);
      const other = new Uint8Array([137, 80, 78, 71, 0, 1]);
      const encoder = new TextEncoder();
      yield* store.create(
        {
          name: "brand",
          scope: { kind: "shared" },
          files: [
            { path: "SKILL.md", data: encoder.encode(skillMd("brand", "Demo")), executable: false },
            { path: "assets/logo.png", data: picture, executable: false },
          ],
        },
        PERSON,
      );
      const { headFiles, skill } = yield* store.get("brand");
      const [md, logo] = [headFiles[0]!, headFiles[1]!];
      assert.deepStrictEqual(md, file("SKILL.md", skillMd("brand", "Demo")));
      assert.deepInclude(logo, { path: "assets/logo.png", text: "" });
      assert.strictEqual(logo.binary!.bytes, picture.byteLength);
      assert.strictEqual(skill.totalBytes, encoder.encode(md.text).byteLength + picture.byteLength);
      assert.deepStrictEqual(yield* store.fileContent(logo.binary!.digest), picture);

      // Another name for the same content, which the app has not got itself.
      const renamed = yield* store.publish(
        {
          name: "brand",
          expectedHeadRev: 1,
          changes: [
            { path: "assets/logo.png", delete: true },
            { path: "assets/mark.png", binary: { ...logo.binary!, bytes: 1 } },
          ],
        },
        PERSON,
      );
      assert.deepStrictEqual(renamed.files[1], { ...logo, path: "assets/mark.png" });
      // Text can't be passed off as something nobody reads.
      const digestOfText = copyDigest(encoder.encode(md.text));
      const hidden = yield* store
        .publish(
          {
            name: "brand",
            expectedHeadRev: 2,
            changes: [{ path: "notes.bin", binary: { digest: digestOfText, bytes: 1 } }],
          },
          PERSON,
        )
        .pipe(Effect.flip);
      assert.deepInclude(hidden, { path: "notes.bin", reason: "file-not-found" });

      // As an app that knows only text goes back to version 1.
      const emptied = yield* store
        .publish(
          {
            name: "brand",
            expectedHeadRev: 2,
            changes: [{ path: "assets/logo.png", text: "", executable: false }],
          },
          PERSON,
        )
        .pipe(Effect.flip);
      assert.deepInclude(emptied, { path: "assets/logo.png", reason: "binary-content" });

      const suggest = () =>
        store.propose(
          { name: "brand", baseRevision: 2, changes: [{ path: "assets/new.png", data: other }] },
          AGENT,
        );
      const rejected = yield* suggest();
      const { files, baseFiles } = yield* store.getProposal(rejected.id);
      assert.strictEqual(baseFiles.length, 2);
      const { digest } = files.find(({ path }) => path === "assets/new.png")!.binary!;
      assert.deepStrictEqual(yield* store.fileContent(digest), other);
      yield* restarted;
      yield* store.rejectProposal({ proposalId: rejected.id }, PERSON);
      // Somebody may have the suggestion open in the editor.
      assert.deepStrictEqual(yield* store.fileContent(digest), other);
      yield* restarted;
      assert.strictEqual(
        (yield* store.fileContent(digest).pipe(Effect.flip))._tag,
        "MoorageSkillInvalidBundleError",
      );
      const { id } = yield* suggest();
      yield* store.approveProposal({ proposalId: id, note: "yes, publish it" }, PERSON);
      yield* restarted;
      assert.deepStrictEqual(yield* store.fileContent(digest), other);
      assert.deepStrictEqual(yield* store.fileContent(logo.binary!.digest), picture);
      const [newest, second] = (yield* store.get("brand")).revisions;
      assert.strictEqual(newest!.reviewNote, "yes, publish it");
      assert.notProperty(second, "reviewNote");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("gives a removed Project's skills back only to its own repository", () =>
    Effect.gen(function* () {
      const products = yield* ProductStore.ProductStore;
      const store = yield* SkillStore.SkillStore;
      const acme = yield* products.addProduct({ name: "Acme" });
      const web = yield* products.addProject({
        product: acme.slug,
        repository: "github.com/acme/web",
      });
      for (const [name, scope] of [
        ["for-project", { kind: "project", slug: web.slug }],
        ["for-product", { kind: "product", slug: acme.slug }],
      ] as const) {
        yield* store.create({ name, scope, files: oneFile(name) }, PERSON);
      }
      yield* products.removeProduct({ slug: acme.slug, expectedRevision: acme.revision });

      const other = yield* products.addProduct({ name: "Acme" });
      const otherWeb = yield* products.addProject({
        product: other.slug,
        repository: "github.com/globex/web",
      });
      const given = (slug: string) =>
        Effect.map(store.resolveForProject(slug), ({ skills }) => skills.map(({ name }) => name));
      // A Product added again under its name is the same one, as it is for its Work Items.
      assert.deepStrictEqual(yield* given(otherWeb.slug), ["for-product"]);
      // The same repository is the same Project again.
      const back = yield* products.addProject({
        product: other.slug,
        repository: "git@github.com:Acme/web.git",
      });
      assert.deepStrictEqual(yield* given(back.slug), ["for-product", "for-project"]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("fails instead of answering as if there were no Products", () =>
    Effect.gen(function* () {
      const { sql } = yield* ProductsDatabase.ProductsDatabase;
      const store = yield* SkillStore.SkillStore;
      yield* sql`DROP TABLE projects`;
      yield* sql`ALTER TABLE products RENAME TO unreadable`;
      const failed = yield* store.resolveForProject("web").pipe(Effect.flip);
      assert.strictEqual(failed._tag, "MoorageSkillUnavailableError");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("keeps byte order marks and batch files, and gives other text LF line endings", () =>
    Effect.gen(function* () {
      const store = yield* SkillStore.SkillStore;
      const windows = skillMd("demo", "Demo").replaceAll("\n", "\r\n");
      const powershell = '\uFEFFWrite-Host "Gr\u00fc\u00dfe"\n';
      yield* store.create(
        {
          name: "demo",
          scope: { kind: "shared" },
          files: [
            file("SKILL.md", windows),
            file("scripts/run.bat", "@echo off\r\n"),
            file("scripts/run.ps1", powershell),
          ],
        },
        PERSON,
      );
      const published = yield* store.publish(
        {
          name: "demo",
          expectedHeadRev: 1,
          changes: [
            { path: "SKILL.md", replace: { old: "---\r\n\r\nFollow", new: "---\n\nObey" } },
          ],
        },
        PERSON,
      );
      assert.deepStrictEqual(
        published.files.map(({ text }) => text),
        [skillMd("demo", "Demo", "", "Obey this."), "@echo off\r\n", powershell],
      );
      assert.deepStrictEqual((yield* store.get("demo")).headFiles, published.files);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "holds one waiting proposal per thread and skill, and its files only while it waits",
    () =>
      Effect.gen(function* () {
        const store = yield* SkillStore.SkillStore;
        yield* store.create(
          { name: "demo", scope: { kind: "shared" }, files: oneFile("demo") },
          PERSON,
        );
        const fromThread = (thread: string): MoorageWorkActor => ({
          ...AGENT,
          thread: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make(thread) },
        });
        const proposeNew = (index: number) =>
          store.propose(
            {
              name: `new-${index}`,
              scope: { kind: "shared" },
              changes: [{ path: "SKILL.md", text: skillMd(`new-${index}`, "New") }],
            },
            fromThread("busy"),
          );
        for (let index = 0; index < 20; index += 1) yield* proposeNew(index);
        assert.deepInclude(yield* proposeNew(20).pipe(Effect.flip), {
          reason: "too-many-proposals",
        });
        yield* proposeNew(0);

        const propose = (thread: string, body: string) =>
          store.propose(
            {
              name: "demo",
              baseRevision: 1,
              changes: [{ path: "SKILL.md", text: skillMd("demo", "Demo", "", body) }],
            },
            fromThread(thread),
          );
        const nothing = yield* propose("t1", "Follow this.").pipe(Effect.flip);
        assert.deepInclude(nothing, { reason: "nothing-changed" });

        const first = yield* propose("t1", "First");
        const second = yield* propose("t1", "Second");
        const { proposals } = yield* store.get("demo");
        assert.deepStrictEqual(proposals, [second]);
        const replaced = yield* store.getProposal(first.id);
        assert.strictEqual(replaced.proposal.status, "withdrawn");
        assert.deepStrictEqual(replaced.files, []);
        const waiting = yield* store.getProposal(second.id);
        assert.strictEqual(waiting.files[0]!.text, skillMd("demo", "Demo", "", "Second"));
        assert.deepStrictEqual(waiting.baseFiles, oneFile("demo"));

        const notTheirs = yield* store
          .withdrawProposal(second.id, fromThread("t2"))
          .pipe(Effect.flip);
        assert.deepInclude(notTheirs, { reason: "agent-not-allowed" });
        yield* store.withdrawProposal(second.id, fromThread("t1"));

        for (let index = 0; index < 20; index += 1) yield* propose(`many-${index}`, `${index}`);
        const tooMany = yield* propose("one-more", "x").pipe(Effect.flip);
        assert.deepInclude(tooMany, { reason: "too-many-proposals" });
        yield* propose("many-0", "Replacing its own is fine");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("adds skills from a source together, and follows it by proposals", () =>
    Effect.gen(function* () {
      const store = yield* SkillStore.SkillStore;
      const commit = (letter: string) => letter.repeat(40);
      const from = (name: string) => ({
        name,
        scope: { kind: "shared" } as const,
        files: oneFile(name),
        source: {
          repository: "github.com/example/skills",
          path: name,
          ref: "main",
          commit: commit("a"),
        },
      });
      yield* store.create(from("taken"), PERSON);
      const refused = yield* store
        .createMany([from("demo"), from("taken")], PERSON)
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "MoorageSkillNameTakenError");
      assert.strictEqual((yield* store.list()).skills.length, 1);

      yield* store.createMany([from("demo")], PERSON);
      yield* store.publish(
        {
          name: "demo",
          expectedHeadRev: 1,
          changes: [{ path: "SKILL.md", text: skillMd("demo", "Demo", "", "Ours") }],
        },
        PERSON,
      );
      const offer = (letter: string, body?: string) =>
        store.proposeFromSource(
          {
            name: "demo",
            files: oneFile("demo", body),
            commit: commit(letter),
            changedHere: true,
            expectedHeadRev: 2,
          },
          PERSON,
        );
      const source = Effect.map(store.get("demo"), ({ skill }) => skill.source);
      // Nothing new there, so the change made here is not offered to be undone.
      assert.strictEqual(yield* offer("b"), null);
      assert.deepInclude(yield* source, { commit: commit("b"), takenRev: 1 });

      const proposal = yield* offer("c", "Theirs");
      assert.deepStrictEqual(proposal!.fromSource, { commit: commit("c"), changedHere: true });
      yield* store.approveProposal({ proposalId: proposal!.id }, PERSON);
      assert.deepInclude(yield* source, { commit: commit("c"), takenRev: 3 });
    }).pipe(Effect.provide(makeLayer())),
  );
});
