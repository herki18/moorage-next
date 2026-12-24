import { assert, describe, it } from "@effect/vitest";

import { claudeSkillsNote, skillsIndex, withPickedSkills } from "./skillsText.ts";

const skill = (name: string, mode: "listed" | "on_request" = "listed") => ({
  name,
  description: `About ${name}, with an emoji 🚀 and enough words to fill the line it gets. `.repeat(
    4,
  ),
  mode,
  scope: "shared" as const,
  rev: 1,
});

describe("withPickedSkills", () => {
  it("leaves the message as typed, and asks to read what the agent has not loaded", () => {
    const loaded = new Set(["alpha"]);
    const picked = (text: string, from?: number) => withPickedSkills(text, { loaded, from });
    for (const text of ["Use $moorage:alpha.", "$review and $beta", "$moorage: is a prefix"]) {
      assert.strictEqual(picked(text), text);
    }
    const text = picked("€moorage:beta, then $moorage:alpha");
    assert.isTrue(text.startsWith("€moorage:beta, then $moorage:alpha\n\n"));
    assert.include(text, "`beta` here");
    assert.include(text, "`skill_read`");
    const history = "Earlier: $moorage:beta\n";
    assert.strictEqual(picked(`${history}Go on`, history.length), `${history}Go on`);
  });
});

describe("the skills text", () => {
  it("stays inside one Codex entry, however many skills there are and changed", () => {
    const long = (index: number) => `skill-${index}-`.padEnd(64, "x");
    const listed = Array.from({ length: 64 }, (_, index) => skill(long(index)));
    const asked = Array.from({ length: 20 }, (_, index) => skill(long(100 + index), "on_request"));
    const text = skillsIndex({
      skills: [...listed, ...asked],
      propose: true,
      changed: asked.map(({ name }) => name),
    });
    assert.isBelow(Buffer.byteLength(text), 3_900);
    assert.include(text, "skill_propose");
  });

  it("is empty without skills, and says so once a thread had some", () => {
    assert.strictEqual(skillsIndex({ skills: [], propose: true, ended: false }), "");
    assert.include(skillsIndex({ skills: [], propose: true, ended: true }), "no managed skills");
    const skills = [skill("alpha")];
    assert.strictEqual(claudeSkillsNote({ skills, ended: false, changed: [] }), "");
    assert.include(claudeSkillsNote({ skills, ended: true, changed: [] }), "`moorage:alpha`");
  });

  it("does not offer a skill that waits to be asked for", () => {
    const skills = [skill("alpha"), skill("beta", "on_request")];
    const text = skillsIndex({ skills, propose: false });
    assert.include(text, "`alpha`");
    assert.notInclude(text, "beta");
    assert.notInclude(text, "skill_propose");
    // But one that was picked before and has another version now.
    assert.include(skillsIndex({ skills, propose: false, changed: ["beta"] }), "`beta` (v1)");
  });
});
