import { describe, expect, it } from "vite-plus/test";

import {
  buildStarterSkillMd,
  diffSkillFiles,
  SAVE_AS_SKILL_PROMPT,
  skillFileChanges,
  skillMdHead,
  withSaveAsSkillPrompt,
  withSkillDescription,
} from "./moorageSkills.ts";

const file = (path: string, text: string, executable = false) => ({ path, text, executable });

describe("the description in SKILL.md", () => {
  it.each([
    ["plain text", "Use before a release"],
    ["a colon", "Use when: releasing"],
    ["a number sign", "Run it #1"],
    ["what YAML reads as another type", "true"],
    ["quotes and lines", 'Say "hello"\nand stop'],
  ])("reads back %s", (_, description) => {
    const skillMd = buildStarterSkillMd({ name: "release", description });
    expect(skillMdHead(skillMd)).toEqual({ name: "release", description });
  });

  it("replaces a value over several lines and leaves the rest alone", () => {
    const skillMd =
      "---\r\nname: release\r\ndescription: >-\r\n  Two\r\n\r\n  lines\r\n# kept\r\nallowed-tools: Bash\r\n---\r\n\r\ndescription: body\r\n";
    expect(withSkillDescription(skillMd, "One")).toBe(
      "---\r\nname: release\r\ndescription: One\r\n# kept\r\nallowed-tools: Bash\r\n---\r\n\r\ndescription: body\r\n",
    );
  });
});

describe("diffSkillFiles", () => {
  const before = [
    file("SKILL.md", "same"),
    file("references/old.md", "old"),
    file("scripts/run.sh", "echo"),
  ];
  const after = [
    file("SKILL.md", "same"),
    file("scripts/new.sh", "new", true),
    file("scripts/run.sh", "echo", true),
  ];

  it("shows a file that only became executable", () => {
    expect(
      diffSkillFiles(before, after).map(({ path, kind, executable }) => [path, kind, executable]),
    ).toEqual([
      ["references/old.md", "removed", null],
      ["scripts/new.sh", "added", "added"],
      ["scripts/run.sh", "changed", "added"],
    ]);
  });

  it("makes the changes that publish it", () => {
    expect(skillFileChanges(before, after)).toEqual([
      { path: "references/old.md", delete: true },
      { path: "scripts/new.sh", text: "new", executable: true },
      { path: "scripts/run.sh", text: "echo", executable: true },
    ]);
  });

  // An empty text would replace the picture for good.
  it("sends a file that is not text by its digest", () => {
    const picture = (digest: string) => ({
      ...file("assets/logo.png", ""),
      binary: { digest: digest.repeat(64), bytes: 9 },
    });
    expect(skillFileChanges([picture("a")], [picture("b")])).toEqual([
      { path: "assets/logo.png", binary: picture("b").binary, executable: false },
    ]);
  });
});

it("asking to save a skill keeps what is typed and adds the request once", () => {
  const asked = withSaveAsSkillPrompt("Only for hotfixes.\n");
  expect(asked).toBe(`Only for hotfixes.\n\n${SAVE_AS_SKILL_PROMPT}`);
  expect(withSaveAsSkillPrompt(`${asked} Call it hotfix.`)).toBe(`${asked} Call it hotfix.`);
});
