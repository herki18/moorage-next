import {
  buildProductInstructions,
  productInstructionSections,
} from "@t3tools/provider-core/server/moorageInstructions";
import * as Tool from "effect/ai/Tool";
import * as Schema from "effect/Schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../../provider/CodexDeveloperInstructions.ts";
import { HtmlRenderToolkit } from "../../mcp/toolkits/html/tools.ts";
import { addedParameters, MOORAGE_TOOLS } from "../agentTools.testkit.ts";
import { skillsIndex } from "../skills/skillsText.ts";
import budget from "./agentContext.json" with { type: "json" };
import { agentRules } from "./agentRules.ts";
import { setTurnInstalled } from "./heavyCommands.ts";
import { HELPER_WORK_TOOLS, helperWorkRules, WORK_TOOLS, workRules } from "./workRules.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

const rulesFor = (driver: string, helper = false, linked = false) =>
  agentRules({
    driver,
    capabilities: new Set(["orchestration", "work", "skills", "skills-propose"]),
    helper,
    linked,
  });

describe("what Moorage Next adds to an agent's context", () => {
  beforeAll(() => setTurnInstalled(true));
  afterAll(() => setTurnInstalled(false));

  it("matches the committed budget", () => {
    const rulesBytes = (...agent: Parameters<typeof rulesFor>) =>
      bytes(buildProductInstructions(rulesFor(...agent)));
    expect(
      {
        claudeRulesBytes: rulesBytes("claudeAgent"),
        codexRulesBytes: rulesBytes("codex"),
        helperRulesBytes: rulesBytes("codex", true),
        linkedRulesBytes: rulesBytes("codex", false, true),
        skillListBytes: bytes(
          skillsIndex({
            skills: [
              {
                name: "deploy",
                description: "How to deploy.",
                mode: "listed",
                scope: "shared",
                rev: 1,
              },
            ],
            propose: true,
          }),
        ),
        // T3 Code measures its own in provider/AgentContextBudget.test.ts.
        toolListJsonBytes: bytes(
          encodeJson([
            ...MOORAGE_TOOLS.map((tool) => ({
              name: tool.name,
              description: Tool.getDescription(tool),
              inputSchema: Tool.getJsonSchema(tool),
            })),
            addedParameters(HtmlRenderToolkit.tools.html_render),
          ]),
        ),
      },
      "Set agentContext.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
    ).toEqual(budget);
  });

  it("names each Work tool, as Claude and Pi find them by name", () => {
    const missing = (tools: ReadonlyArray<string>, rules: string) =>
      tools.filter((tool) => !rules.includes(`\`${tool}\``));
    expect(missing(WORK_TOOLS, workRules(""))).toEqual([]);
    expect(missing(HELPER_WORK_TOOLS, helperWorkRules(""))).toEqual([]);
    // The rules leave this to the tools that write an item.
    for (const name of ["work_file", "work_update"]) {
      const tool = MOORAGE_TOOLS.find((entry) => entry.name === name)!;
      expect(Tool.getDescription(tool)).toContain("no file paths, line numbers or Given/When/Then");
    }
  });

  it("stays below what Codex takes in one entry", () => {
    for (const helper of [false, true]) {
      for (const section of productInstructionSections(rulesFor("codex", helper, true))) {
        expect(bytes(section)).toBeLessThan(CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
      }
    }
  });
});
