import { describe, expect, it } from "vite-plus/test";

import { buildSkillZip } from "./bundleHelpers";
import { entriesOfDrop, entriesOfZip, readSkillImport, type ImportEntry } from "./importFiles";
import { skillContentOf, unsentData } from "./skillContent";

const SKILL = "---\nname: release\ndescription: >\n  Ships a\n  release.\n---\nRun it.\n";

const entry = (path: string, text: string | Uint8Array = "text"): ImportEntry => {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return {
    path,
    file: { size: bytes.byteLength, executable: false, read: async () => bytes },
  };
};

const read = async (...entries: ReadonlyArray<ImportEntry>) => {
  const { skills, outside } = await readSkillImport(entries);
  const [found, another] = skills;
  if (found === undefined || another !== undefined) throw new Error(`${skills.length} skills`);
  return {
    ...found,
    paths: found.files.map(({ path }) => path),
    left: [...found.leftOut, ...outside].map(({ path, reason }) => `${path}: ${reason}`),
  };
};

/** A dropped folder whose `references/` can't be read, as the browser hands it over. */
function dropWithLockedFolder(): DataTransfer {
  const file = (name: string, text: string) => ({
    name,
    isDirectory: false,
    file: (done: (file: File) => void) => done(new File([text], name)),
  });
  const folder = (name: string, children: ReadonlyArray<unknown> | null) => ({
    name,
    isDirectory: true,
    createReader: () => {
      let handed = false;
      return {
        readEntries: (done: (batch: ReadonlyArray<unknown>) => void, fail: () => void) => {
          if (children === null) return fail();
          const batch = handed ? [] : children;
          handed = true;
          done(batch);
        },
      };
    },
  });
  const root = folder("release", [file("SKILL.md", SKILL), folder("references", null)]);
  return { files: [], items: [{ webkitGetAsEntry: () => root }] } as unknown as DataTransfer;
}

describe("importing a skill", () => {
  it("names a folder that could not be read instead of losing its files", async () => {
    const { paths, left } = await read(...((await entriesOfDrop(dropWithLockedFolder())) ?? []));
    expect(paths).toEqual(["SKILL.md"]);
    expect(left).toEqual(["references/: unreadable"]);
  });

  it("says which files stay behind, why, and which of them the skill names", async () => {
    const { paths, leftOut } = await read(
      entry("release/SKILL.md", `${SKILL}See .photo.png.\n`),
      entry("release/templates/notes.md"),
      entry("release/.photo.png", new Uint8Array([137, 80, 0, 1])),
      entry("release/big.md", "x".repeat(1024 * 1024 + 1)),
      entry("release/.env"),
      entry("release/.git/config"),
    );
    expect(paths).toEqual(["SKILL.md", "templates/notes.md"]);
    expect(leftOut).toEqual([
      { path: ".photo.png", reason: "name", named: true },
      { path: "big.md", reason: "too-large", named: false },
      { path: ".env", reason: "name", named: false },
    ]);
  });

  it("finds every skill inside other folders, each with its own files", async () => {
    const found = await read(
      entry("repo-main/README.md"),
      entry("repo-main/src/a.ts"),
      entry("repo-main/src/b.ts"),
      entry("repo-main/skills/release/SKILL.md", SKILL),
      entry("repo-main/skills/release/examples/other/SKILL.md", SKILL),
    );
    expect(found.folder).toBe("repo-main/skills/release/");
    expect(found.paths).toEqual(["SKILL.md"]);
    expect(found.left).toEqual([
      "examples/other/SKILL.md: second",
      "repo-main/README.md: outside",
      "repo-main/src/: outside",
    ]);
    const { skills, outside } = await readSkillImport([
      entry("skills/a/SKILL.md", `${SKILL}See skills/shared/.\n`),
      entry("skills/a-long/SKILL.md", SKILL),
      entry("skills/a-long/notes.md"),
      entry("skills/deeper/b/SKILL.md", SKILL),
      entry("skills/shared/x.md"),
      entry("skills/shared/y.md"),
    ]);
    expect(skills.map(({ folder, files }) => [folder, files.map(({ path }) => path)])).toEqual([
      ["skills/a-long/", ["SKILL.md", "notes.md"]],
      ["skills/a/", ["SKILL.md"]],
      ["skills/deeper/b/", ["SKILL.md"]],
    ]);
    expect(outside).toEqual([{ path: "skills/shared/", reason: "outside", named: true }]);
    expect((await readSkillImport([entry("notes.md")])).skills).toEqual([]);
  });

  it("takes back the zip it saves, with its pictures and its scripts still executable", async () => {
    const picture = new Uint8Array([137, 80, 78, 71, 13, 10, 0, 255]);
    const files = [
      { path: "SKILL.md", text: SKILL, executable: false },
      { path: "assets/logo.png", ...skillContentOf("logo.png", picture), executable: false },
      { path: "scripts/tool", text: "echo ok\n", executable: true },
    ];
    const zip = new File([(await buildSkillZip("release", files))!], "release-v1.zip");
    const found = await read(...((await entriesOfZip(zip)) ?? []));
    expect(found.files).toEqual(files);
    const binary = found.files[1]?.binary;
    expect(binary && unsentData(binary)).toEqual(picture);
    expect(await entriesOfZip(new File(["no zip"], "broken.zip"))).toBeNull();
  });
});
