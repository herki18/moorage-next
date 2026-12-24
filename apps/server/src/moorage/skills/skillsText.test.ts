import { assert, describe, it } from "@effect/vitest";

import { claudeSkillsNote, skillsIndex, withPickedSkills } from "./skillsText.ts";

const skill = (name: string, mode: "listed" | "on_request" = "listed") => ({
  name,
  description: `About ${name}, with an emoji 🚀 and enough words to fill the line it gets. `.repeat(
    4,
  ),
  mode,
  rev: 1,
});

describe("withPickedSkills", () => {
  const picked = (text: string, plugin = false, from = 0) =>
    withPickedSkills(text, { active: ["alpha", "beta"], native: ["alpha"], plugin, from });

  it("names a skill as the agent lists it, and asks for one it does not list", () => {
    assert.strictEqual(picked("Use $moorage:alpha."), "Use $alpha.");
    assert.strictEqual(picked("Use $moorage:alpha.", true), "Use $moorage:alpha.");
    for (const plugin of [true, false]) {
      const text = picked("€moorage:beta, then ship", plugin);
      assert.isTrue(text.startsWith("€moorage:beta, then ship\n\n"));
      assert.include(text, "`beta`");
      assert.include(text, "`skill_read`");
    }
  });

  it("leaves other skills and earlier history as written", () => {
    assert.strictEqual(picked("$review and $moorage:gone"), "$review and $moorage:gone");
    const history = "Earlier: $moorage:beta $moorage:alpha\n";
    assert.strictEqual(
      picked(`${history}Now $moorage:alpha`, false, history.length),
      `${history}Now $alpha`,
    );
  });
});

describe("the skills text", () => {
  it("stays inside one Codex entry and says how many it leaves out", () => {
    const text = skillsIndex({
      skills: Array.from({ length: 64 }, (_, index) => skill(`skill-${index}`)),
      propose: true,
    });
    assert.isBelow(Buffer.byteLength(text), 3_500);
    const shown = text.match(/^- `skill-/gm)!.length;
    assert.include(text, `- and ${64 - shown} more`);
    assert.include(text, "skill_propose");
  });

  it("is empty without skills, and says so once a thread had some", () => {
    assert.strictEqual(skillsIndex({ skills: [], propose: true, ended: false }), "");
    assert.include(skillsIndex({ skills: [], propose: true, ended: true }), "no managed skills");
    assert.strictEqual(claudeSkillsNote({ skills: [skill("alpha")], ended: false }), "");
    assert.include(claudeSkillsNote({ skills: [skill("alpha")], ended: true }), "`moorage:alpha`");
  });

  it("does not offer a skill that waits to be asked for", () => {
    const text = skillsIndex({
      skills: [skill("alpha"), skill("beta", "on_request")],
      propose: false,
    });
    assert.include(text, "`alpha`");
    assert.notInclude(text, "beta");
    assert.notInclude(text, "skill_propose");
  });
});
