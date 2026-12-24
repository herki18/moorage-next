import {
  MOORAGE_SKILL_NAME_PATTERN,
  type MoorageSkillFile,
  type MoorageSkillInvalidBundleReason,
  type MoorageSkillLinkEntry,
} from "@t3tools/contracts/moorageSkills";
import {
  checkSkillBundle,
  isReservedSkillName,
  readSkillFrontmatter,
} from "@t3tools/shared/moorageSkillBundle";

import type { SkillFolder } from "./github/skillArchive.ts";

const isTooLarge = (reason: MoorageSkillInvalidBundleReason) =>
  reason === "too-many-files" || reason === "file-too-large" || reason === "bundle-too-large";

const skillMdOf = (files: ReadonlyArray<MoorageSkillFile>) =>
  files.find((file) => file.path === "SKILL.md" && file.binary === undefined)?.text;

/** What a found folder holds, and why it can't be added. */
export function entryOf(folder: SkillFolder, taken: ReadonlySet<string>): MoorageSkillLinkEntry {
  const { path, leftOut } = folder;
  const files = folder.files.map(({ content: _, ...file }): MoorageSkillFile => file);
  const skillMd = skillMdOf(files);
  const head = skillMd === undefined ? null : readSkillFrontmatter(skillMd);
  const written = head?.problem === null ? head.fields.name : undefined;
  const name = typeof written === "string" ? written : "";
  const { problem, notices, description } = checkSkillBundle(name, files);
  const entry = { path, name, description, files, notices, leftOut, detail: null };
  if (folder.tooLarge !== null || (problem !== null && isTooLarge(problem.reason)))
    return {
      ...entry,
      files: files.filter((file) => file.path === "SKILL.md"),
      problem: "too-large",
    };
  if (skillMd === undefined) return { ...entry, problem: "invalid", detail: "binary-content" };
  if (
    head?.problem === null &&
    (!MOORAGE_SKILL_NAME_PATTERN.test(name) || isReservedSkillName(name))
  )
    return { ...entry, problem: "invalid", detail: "invalid-name" };
  if (problem !== null) return { ...entry, problem: "invalid", detail: problem.reason };
  return { ...entry, problem: taken.has(name) ? "name-taken" : null };
}
