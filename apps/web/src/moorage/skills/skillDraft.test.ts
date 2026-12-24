import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MoorageSkillRevisionConflictError,
  type MoorageSkillDetail,
  type MoorageSkillFile,
  type MoorageSkillPublishInput,
  type MoorageSkillPublishResult,
} from "@t3tools/contracts/moorageSkills";
import { describe, expect, it } from "vite-plus/test";

import { buildSkillZipBytes, parseSkillFrontmatter, syncFrontmatterName } from "./bundleHelpers";
import {
  computeBundleDiffChanges,
  rebaseSkillFiles,
  SkillDraft,
  validateSkillFilePath,
} from "./skillDraft";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

const ENV_ID = EnvironmentId.make("env-test");
const DIGEST = "a".repeat(64);

function makeDetail(input: {
  readonly name?: string;
  readonly revision?: number;
  readonly headRev?: number;
  readonly files: ReadonlyArray<MoorageSkillFile>;
  readonly actorName?: string;
}): MoorageSkillDetail {
  const name = input.name ?? "release-checklist";
  const revision = input.revision ?? 1;
  const headRev = input.headRev ?? 1;
  return {
    skill: {
      name,
      description: "Release checklist skill",
      scope: { kind: "shared" },
      headRev,
      headDigest: DIGEST,
      revision,
      fileCount: input.files.length,
      totalBytes: input.files.reduce((sum, file) => sum + file.text.length, 0),
      hasScripts: input.files.some((file) => file.path.startsWith("scripts/")),
      retiredAt: null,
      createdAt: 1000,
      updatedAt: 2000,
      bindings: [],
      pendingProposalCount: 0,
      notices: [],
    },
    revisions: [
      {
        rev: headRev,
        digest: DIGEST,
        description: "Release checklist skill",
        fileCount: input.files.length,
        totalBytes: input.files.reduce((sum, file) => sum + file.text.length, 0),
        hasScripts: input.files.some((file) => file.path.startsWith("scripts/")),
        actor: { type: "person", name: input.actorName ?? "Alice" },
        note: `Publish v${headRev}`,
        createdAt: 2000,
        reviewedAt: 2000,
        reviewedBy: { type: "person", name: input.actorName ?? "Alice" },
      },
    ],
    headFiles: [...input.files],
    proposals: [],
  };
}

const BASE_SKILL_MD: MoorageSkillFile = {
  path: "SKILL.md",
  text: "---\nname: release-checklist\ndescription: Release checklist\n---\n\n# Steps\n",
  executable: false,
};

const BASE_REF: MoorageSkillFile = {
  path: "references/notes.md",
  text: "# Notes\n",
  executable: false,
};

const BASE_SCRIPT: MoorageSkillFile = {
  path: "scripts/check.sh",
  text: "#!/usr/bin/env bash\necho ok\n",
  executable: true,
};

describe("skillDraft pure helpers", () => {
  it("validates bundle paths strictly", () => {
    expect(validateSkillFilePath("SKILL.md")).toBe("SKILL.md");
    expect(validateSkillFilePath("references/guide.md")).toBe("references/guide.md");
    expect(validateSkillFilePath("scripts/sub/run.sh")).toBe("scripts/sub/run.sh");
    expect(validateSkillFilePath("../escape.md")).toBeNull();
    expect(validateSkillFilePath("other/file.txt")).toBeNull();
    expect(validateSkillFilePath("references/")).toBeNull();
    expect(validateSkillFilePath("scripts/CON.sh")).toBeNull();
  });

  it("computes minimal bundle changes including adds, edits, chmod, and deletes", () => {
    const base = [BASE_SKILL_MD, BASE_REF, BASE_SCRIPT];
    const next: ReadonlyArray<MoorageSkillFile> = [
      BASE_SKILL_MD,
      { ...BASE_SCRIPT, executable: false },
      { path: "references/extra.md", text: "Extra", executable: false },
    ];
    const changes = computeBundleDiffChanges(base, next);
    expect(changes).toEqual([
      { path: "references/notes.md", delete: true },
      { path: "references/extra.md", text: "Extra", executable: false },
      { path: "scripts/check.sh", text: BASE_SCRIPT.text, executable: false },
    ]);
  });

  it("rebases non-overlapping file edits cleanly and flags overlapping edits", () => {
    const base = [BASE_SKILL_MD, BASE_REF, BASE_SCRIPT];
    const local: ReadonlyArray<MoorageSkillFile> = [
      { ...BASE_SKILL_MD, text: `${BASE_SKILL_MD.text}local edit\n` },
      BASE_REF,
      { ...BASE_SCRIPT, text: `${BASE_SCRIPT.text}# local\n` },
    ];
    const remote: ReadonlyArray<MoorageSkillFile> = [
      BASE_SKILL_MD,
      { ...BASE_REF, text: "# Remote notes\n" },
      { ...BASE_SCRIPT, text: `${BASE_SCRIPT.text}# remote\n` },
    ];

    const rebased = rebaseSkillFiles(base, local, remote);
    expect(rebased.conflictedPaths).toEqual(["scripts/check.sh"]);
    expect(rebased.files).toEqual([
      { ...BASE_SKILL_MD, text: `${BASE_SKILL_MD.text}local edit\n` },
      { ...BASE_REF, text: "# Remote notes\n" },
      { ...BASE_SCRIPT, text: `${BASE_SCRIPT.text}# local\n` },
    ]);
  });

  it("parses and syncs SKILL.md frontmatter and builds valid zip archives", () => {
    const parsed = parseSkillFrontmatter(BASE_SKILL_MD.text);
    expect(parsed).toEqual({ name: "release-checklist", description: "Release checklist" });
    const synced = syncFrontmatterName(BASE_SKILL_MD.text, "deploy-checklist");
    expect(parseSkillFrontmatter(synced).name).toBe("deploy-checklist");

    const zip = buildSkillZipBytes("release-checklist", [BASE_SKILL_MD, BASE_SCRIPT]);
    expect(zip[0]).toBe(0x50);
    expect(zip[1]).toBe(0x4b);
    expect(zip[2]).toBe(0x03);
    expect(zip[3]).toBe(0x04);
  });
});

describe("SkillDraft", () => {
  it("persists local edits across reload and supports add/rename/delete/+x", () => {
    const storage = createMemoryStorage();
    const detail = makeDetail({ files: [BASE_SKILL_MD, BASE_SCRIPT] });
    const draft = new SkillDraft(ENV_ID, detail, { storage });

    expect(draft.read().status).toBe("clean");
    draft.updateFile("SKILL.md", `${BASE_SKILL_MD.text}Step 1\n`);
    expect(draft.addFile("references/checklist.md", "# Check").ok).toBe(true);
    expect(draft.renameFile("references/checklist.md", "references/pre-release.md").ok).toBe(true);
    draft.setExecutable("scripts/check.sh", false);
    expect(draft.deleteFile("SKILL.md").ok).toBe(false);

    expect(draft.read().dirty).toBe(true);
    expect(draft.read().status).toBe("dirty");

    const restored = new SkillDraft(ENV_ID, detail, { storage });
    expect(restored.read().dirty).toBe(true);
    expect(restored.read().files.map((file) => file.path)).toEqual([
      "SKILL.md",
      "references/pre-release.md",
      "scripts/check.sh",
    ]);
    expect(restored.read().files.find((file) => file.path === "scripts/check.sh")?.executable).toBe(
      false,
    );
  });

  it("fast-forwards metadata-only revision bumps without flagging a false conflict", () => {
    const storage = createMemoryStorage();
    const detailV1 = makeDetail({ revision: 1, headRev: 1, files: [BASE_SKILL_MD] });
    const draft = new SkillDraft(ENV_ID, detailV1, { storage });
    draft.updateFile("SKILL.md", `${BASE_SKILL_MD.text}Draft line\n`);

    const detailBindingUpdated = makeDetail({ revision: 2, headRev: 1, files: [BASE_SKILL_MD] });
    draft.follow(detailBindingUpdated);

    expect(draft.read().status).toBe("dirty");
    expect(draft.read().baseRevision).toBe(2);
    expect(draft.read().other).toBeNull();
  });

  it("detects external publish conflicts and resolves via keepMine, takeOther, and rebase", () => {
    const storage = createMemoryStorage();
    const detailV1 = makeDetail({ revision: 1, headRev: 1, files: [BASE_SKILL_MD, BASE_REF] });
    const detailV2 = makeDetail({
      revision: 2,
      headRev: 2,
      actorName: "Bob",
      files: [BASE_SKILL_MD, { ...BASE_REF, text: "# Updated by Bob\n" }],
    });

    const draftRebase = new SkillDraft(ENV_ID, detailV1, { storage });
    draftRebase.updateFile("SKILL.md", `${BASE_SKILL_MD.text}Local addition\n`);
    draftRebase.follow(detailV2);
    expect(draftRebase.read().status).toBe("changed");
    expect(draftRebase.read().other?.headRev).toBe(2);

    const { conflictedPaths } = draftRebase.rebase();
    expect(conflictedPaths).toEqual([]);
    expect(draftRebase.read().status).toBe("dirty");
    expect(draftRebase.read().baseHeadRev).toBe(2);
    expect(draftRebase.read().files.find((file) => file.path === "references/notes.md")?.text).toBe(
      "# Updated by Bob\n",
    );
    expect(draftRebase.read().files.find((file) => file.path === "SKILL.md")?.text).toContain(
      "Local addition",
    );

    const draftTakeOther = new SkillDraft(ENV_ID, detailV1, { storage: createMemoryStorage() });
    draftTakeOther.updateFile("SKILL.md", `${BASE_SKILL_MD.text}Discard me\n`);
    draftTakeOther.follow(detailV2);
    draftTakeOther.takeOther();
    expect(draftTakeOther.read().status).toBe("clean");
    expect(draftTakeOther.read().files).toEqual(detailV2.headFiles);

    const draftKeepMine = new SkillDraft(ENV_ID, detailV1, { storage: createMemoryStorage() });
    draftKeepMine.updateFile("SKILL.md", `${BASE_SKILL_MD.text}Keep me\n`);
    draftKeepMine.follow(detailV2);
    draftKeepMine.keepMine();
    expect(draftKeepMine.read().status).toBe("dirty");
    expect(draftKeepMine.read().baseHeadRev).toBe(2);
    expect(
      draftKeepMine.read().files.find((file) => file.path === "references/notes.md")?.text,
    ).toBe(BASE_REF.text);
  });

  it("publishes changes and transitions to changed if server reports a revision conflict", async () => {
    const storage = createMemoryStorage();
    const detailV1 = makeDetail({ revision: 1, headRev: 1, files: [BASE_SKILL_MD] });
    const detailV2 = makeDetail({
      revision: 2,
      headRev: 2,
      actorName: "Carol",
      files: [{ ...BASE_SKILL_MD, text: `${BASE_SKILL_MD.text}Carol line\n` }],
    });

    const sentInputs: Array<MoorageSkillPublishInput> = [];
    const draft = new SkillDraft(ENV_ID, detailV1, {
      storage,
      publish: async (input) => {
        sentInputs.push(input);
        if (input.expectedRevision === 1) {
          return {
            problem: "Conflict",
            error: new MoorageSkillRevisionConflictError({
              skillName: "release-checklist",
              expectedRevision: 1,
              actualRevision: 2,
            }),
          };
        }
        const detailV3 = makeDetail({
          revision: 3,
          headRev: 3,
          files: [{ ...BASE_SKILL_MD, text: `${BASE_SKILL_MD.text}My line\n` }],
        });
        return { value: { detail: detailV3, changed: true } satisfies MoorageSkillPublishResult };
      },
      readDetail: async () => detailV2,
    });

    draft.updateFile("SKILL.md", `${BASE_SKILL_MD.text}My line\n`);
    const firstAttempt = await draft.publish("Attempt 1");
    expect(firstAttempt.ok).toBe(false);
    expect(draft.read().status).toBe("changed");
    expect(draft.read().other?.headRev).toBe(2);

    draft.keepMine();
    const secondAttempt = await draft.publish("Force mine");
    expect(secondAttempt.ok).toBe(true);
    expect(draft.read().status).toBe("clean");
    expect(draft.read().baseHeadRev).toBe(3);
    expect(sentInputs).toHaveLength(2);
    expect(sentInputs[1]?.expectedRevision).toBe(2);
  });
});
