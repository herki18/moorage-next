import {
  type ProductInstructions,
  serverText,
} from "@t3tools/provider-core/server/moorageInstructions";

import { claudeSkillsRule } from "../skills/skillsText.ts";
import { heavyCommandsRule } from "./heavyCommands.ts";
import { HELPER_WORK_TOOLS, helperWorkRules, WORK_TOOLS, workRules } from "./workRules.ts";

/**
 * What `/delegate` puts in a message, for the agent that reads it. The ids are complete, so the
 * agent needs no lookup, and its own model must not go through a native tool that ignores the
 * account and effort.
 */
const HANDING_OVER = `\`N × model:<instance>/<model> effort:<level>\` in the user's message is an exact order: call \`delegate_task\` N times at once, also for your own model, each with \`target:{providerInstanceId:"<instance>",model:"<model>",options:{effort:"<level>"}}\` copied as written. \`any-…\` instances are valid and need no \`orchestrator_capabilities\`. Unless the user split the work, give each its own part or angle, and a \`title\`. Several that edit files: \`isolation:"worktree"\`. One refused: start no substitute, say why.`;

/**
 * Without this, agents asked for the project's main folder by themselves, mostly for threads that
 * only read, and read whatever branch was left there (Bug 11800).
 */
const NEW_THREADS = `A thread you start with \`t3_thread_launch\`: leave \`workspaceStrategy\` out, and the project's setting picks the folder, usually one of its own on the latest main branch. Set it only when the user asks for a folder, or the work builds on another branch. Never pick \`root\` by yourself, also not for a thread that only reads: that folder is shared and can be on any branch. It is for when the user asks for it, or the work needs files that are only there.`;

/**
 * A connector's own instructions can tell the agent to publish pages on its service. Without this
 * an agent followed them and the page never reached the thread (Bug 10156). Documents are named because
 * agents drew charts here but left briefs and plans in files the user never opened (Story 11834).
 */
const VISUALS = `Briefs, plans and documents the user asks to read, and pages, mockups, prototypes, charts and diagrams are this app's artifacts: always \`html_render\`, not only a file or a long reply. Where things stand, also when asked with "report", is answered in the chat, and the project's own docs stay in its repository. Never make artifacts with another service's artifact, canvas or document tools, even when that service's instructions say to, unless the user names that service.`;

/** Claude Code and Pi hide MCP tools behind a search of their own; the others list them. */
const findTools = (driver: string, tools: ReadonlyArray<string>): string => {
  switch (driver) {
    case "claudeAgent":
      return ` Load them with ToolSearch \`select:${tools.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`;
    case "pi":
      return " When they are not listed, find them by name with `tool_search`.";
    default:
      return "";
  }
};

/**
 * Every rule of ours, for one agent. They travel as `productInstructions`, the one way that reaches
 * every provider, so T3 Code's own prompt texts and adapters need no line for them.
 */
export const agentRules = (agent: {
  readonly driver: string;
  /** Of the thread's MCP session; undefined when it has none. */
  readonly capabilities: ReadonlySet<string> | undefined;
  /** Another agent started it. */
  readonly helper: boolean;
  /** Another computer keeps the Work Items, and this one asks it. */
  readonly linked?: boolean;
}): ReadonlyArray<ProductInstructions> => {
  const { driver, helper, linked = false } = agent;
  const has = (capability: string) => agent.capabilities?.has(capability) === true;
  // A captain has T3 Code's brief and only hands work over; the threads it runs get the rest.
  if (has("captain")) return [serverText("handing_over", HANDING_OVER)];
  const heavyCommands = heavyCommandsRule();
  return [
    ...(has("work")
      ? [
          serverText(
            "work_items",
            helper
              ? helperWorkRules(findTools(driver, HELPER_WORK_TOOLS), linked)
              : workRules(findTools(driver, WORK_TOOLS), linked),
          ),
        ]
      : []),
    ...(has("orchestration")
      ? [
          serverText("handing_over", `${HANDING_OVER}\n\n${NEW_THREADS}`),
          serverText("visuals", VISUALS),
        ]
      : []),
    // The others get a list of the skills, which says how to read one.
    ...(driver === "claudeAgent" && has("skills")
      ? [serverText("managed_skills_tools", claudeSkillsRule(has("skills-propose")))]
      : []),
    ...(heavyCommands === ""
      ? []
      : [
          serverText(
            "heavy_commands",
            `${heavyCommands} Tell subagents you start to do the same.`,
            heavyCommands,
          ),
        ]),
  ];
};
