import { describe, expect, it } from "vite-plus/test";

import {
  listSkillsForAgents,
  SKILL_LIST_MAX_BYTES,
  skillDescriptionForAgents,
} from "./moorageSkillList.ts";

const words = (length: number) => "word ".repeat(length / 5);
const skill = (
  name: string,
  scope: "project" | "product" | "shared",
  description = words(400),
) => ({
  name,
  scope,
  description,
  rev: 1,
});

describe("what agents see of a skill", () => {
  it("keeps the part of a long description that says when to use it", () => {
    const long = `Writes release notes. ${words(300)}Use when someone asks for a changelog. ${words(300)}`;
    const seen = skillDescriptionForAgents(long);
    expect(seen.length).toBeLessThanOrEqual(160);
    expect(seen).toMatch(/^Writes release notes\. .*… Use when someone asks for a changelog\./);
    expect(skillDescriptionForAgents("Short.\n Use when asked.")).toBe("Short. Use when asked.");
    expect(skillDescriptionForAgents(`Use when asked. ${words(300)}`)).toMatch(
      /^Use when asked\..*…$/,
    );
    expect(skillDescriptionForAgents(words(300)).length).toBeLessThanOrEqual(160);
  });

  it("gives few skills more room, and a Project's own the first place", () => {
    const few = listSkillsForAgents([
      skill("aws", "shared"),
      skill("web", "project"),
      skill("b", "product"),
    ]);
    expect(few.lines.map((line) => line.slice(3, 6))).toEqual(["web", "b` ", "aws"]);
    expect(few.lines[0]!.length).toBeGreaterThan(400);
    expect(few.left).toEqual([]);
  });

  it("names those it has no line for, and stays inside its room", () => {
    const many = [
      ...Array.from({ length: 60 }, (_, index) => skill(`shared-${index}`, "shared")),
      skill("zebra", "project"),
    ];
    const { lines, left } = listSkillsForAgents(many);
    expect(new TextEncoder().encode(lines.join("\n")).byteLength).toBeLessThanOrEqual(
      SKILL_LIST_MAX_BYTES,
    );
    expect(lines[0]).toContain("`zebra`");
    expect(left).toHaveLength(61 - (lines.length - 1));
    expect(lines.at(-1)).toContain(`\`${left[0]}\``);
    expect(lines.at(-1)).toMatch(/\d+ more: `skill_list`/);
  });
});
