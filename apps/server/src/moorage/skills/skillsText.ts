import type { McpProviderSessionMoorageSkills } from "@t3tools/provider-core/server/mcpSession";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";

/** Codex cuts an entry over 4,000 bytes without saying so, and ours adds its tags. */
const SKILLS_INDEX_MAX_BYTES = 3_499;
const DESCRIPTION_MAX_LENGTH = 160;
/** In a message a managed skill is `$moorage:<name>`, as its Claude plugin has it. */
export const MANAGED_SKILL_PREFIX = "moorage:";

type Skills = McpProviderSessionMoorageSkills["skills"];

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= DESCRIPTION_MAX_LENGTH
    ? line
    : `${line.slice(0, DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`;
};

/**
 * Sent each turn to every agent but Claude. Empty for a thread without skills, unless it had some.
 * A skill that waits to be asked for is not in it: the message that picks it says how to read it.
 */
export function skillsIndex(input: {
  readonly skills: Skills;
  readonly propose: boolean;
  readonly ended?: boolean;
  /** For an agent that finds the tools through a search. */
  readonly toolSearch?: boolean;
  /** Nothing is put into worktrees there, and a shell does not run `.sh` files by itself. */
  readonly windows?: boolean;
}): string {
  if (input.skills.length === 0) {
    return input.ended === true
      ? "This thread has no managed skills any more. Don't follow one that was listed or read earlier."
      : "";
  }
  const lines = input.skills
    .filter((skill) => skill.mode === "listed")
    .map((skill) => `- \`${skill.name}\`: ${oneLine(skill.description)}`)
    .toSorted();
  const head = `## Managed skills

Written for this project by its people. This is the current list and replaces any earlier one. Before work that one fits, read it with \`skill_read\`, unless its text is already here, and follow it.${
    input.toolSearch === true ? " When `skill_read` is not listed, find it with `tool_search`." : ""
  } In a message, \`$moorage:name\` or \`$name\` picks one.`;
  const foot = `Their files are read-only copies${
    input.windows === true
      ? ". Run their `.sh` files with Git Bash, by a path with forward slashes."
      : ", also under `.agents/skills/moorage-*`."
  }${input.propose ? " Suggest a change or a new skill with `skill_propose`." : ""}`;
  let list = "";
  for (const [index, line] of lines.entries()) {
    const more = `\n- and ${lines.length - index} more: call \`skill_list\``;
    const last = index === lines.length - 1;
    const next = `${list}\n${line}`;
    if (byteLength(`${head}\n${next}${last ? "" : more}\n\n${foot}`) > SKILLS_INDEX_MAX_BYTES) {
      list += more;
      break;
    }
    list = next;
  }
  return `${head}\n${list === "" ? "" : `${list}\n`}\n${foot}`;
}

/**
 * Claude gets the skills from its plugin, and Claude Code tells a running conversation of a new or
 * changed one by itself. It never says that one is gone.
 */
export function claudeSkillsNote({
  skills,
  ended,
}: Pick<McpProviderSessionMoorageSkills, "skills" | "ended">): string {
  if (!ended) return "";
  if (skills.length === 0) {
    return "This conversation has no managed skills any more. Don't use a `moorage:` skill named earlier.";
  }
  const names = skills.map(({ name }) => `\`${MANAGED_SKILL_PREFIX}${name}\``).join(", ");
  return `The managed skills of this conversation are now ${names}. Any other \`moorage:\` skill named earlier has ended: don't use it.`;
}

const CLAUDE_TOOLS = ["skill_list", "skill_read", "skill_propose"];

/** For Claude's system prompt, which defers MCP tools behind ToolSearch. */
export const claudeSkillsRule = (propose: boolean): string =>
  `## Managed skills

Skills named \`moorage:<name>\` are written for this project by its people. Their files are read-only copies; \`skill_read\` reads one.${
    propose ? " Suggest a change or a new skill with `skill_propose`." : ""
  } Load the tools with ToolSearch \`select:${CLAUDE_TOOLS.slice(0, propose ? 3 : 2)
    .map((tool) => `mcp__t3-code__${tool}`)
    .join(",")}\`.`;

/**
 * `$moorage:<name>` as the agent understands it: Claude's plugin has that name, others list the bare
 * one, and an agent that does not list the skill is asked to read it.
 */
export function withPickedSkills(
  text: string,
  input: {
    readonly active: Iterable<string>;
    readonly native: Iterable<string>;
    readonly plugin: boolean;
    /** Where the user's own words start; earlier text is history. */
    readonly from?: number | undefined;
  },
): string {
  const active = new Set(input.active);
  const native = new Set(input.native);
  const from = input.from ?? 0;
  const toRead = new Set<string>();
  const written = text
    .slice(from)
    .replace(SKILL_MENTION_PATTERN, (match, before: string, mention: string) => {
      if (!mention.startsWith(MANAGED_SKILL_PREFIX)) return match;
      const name = mention.slice(MANAGED_SKILL_PREFIX.length);
      if (native.has(name)) {
        return input.plugin ? match : match.slice(0, -mention.length) + name;
      }
      if (active.has(name)) toRead.add(name);
      return match;
    });
  if (toRead.size === 0) return text.slice(0, from) + written;
  const names = [...toRead].map((name) => `\`${name}\``).join(", ");
  return `${text.slice(0, from)}${written}\n\nThe user picked the managed skill${toRead.size === 1 ? "" : "s"} ${names} here. Before anything else, read ${toRead.size === 1 ? "it" : "each"} with \`skill_read\` and follow it.`;
}
