import type { McpProviderSessionMoorageSkills } from "@t3tools/provider-core/server/mcpSession";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { listSkillsForAgents, skillDescriptionForAgents } from "@t3tools/shared/moorageSkillList";

/** In a message a managed skill is `$moorage:<name>`, as its Claude plugin has it. */
export const MANAGED_SKILL_PREFIX = "moorage:";

type Skills = McpProviderSessionMoorageSkills["skills"];

const NOTE_START = "Note from Moorage, not part of the skill:";
/**
 * Goes with a skill where an agent reads it. In the instructions, far from the moment, agents passed
 * over it: they lost rules they were told, and bent the work to make a wrong check pass.
 */
export const skillNote = (propose: boolean): string =>
  `${NOTE_START} if this skill contradicts itself or the project, or its script fails for that reason, don't change the project to make it pass. Say in your reply what is wrong with the skill${
    propose
      ? ", and suggest the fix with `skill_propose`. When the user gives you a rule that holds from now on and belongs here, finish the task, then suggest that too, once"
      : ""
  }.`;

/** For what agents read on disk. */
export const withSkillNote = (skillMd: string, propose: boolean): string =>
  `${skillMd.trimEnd()}\n\n---\n${skillNote(propose)}\n`;

const NOTE_ON_DISK = new RegExp(`(?:\\r?\\n)+---\\r?\\n${NOTE_START}.*`);
/** An agent can send back the text it read on disk, with something new under the note. */
export const withoutSkillNote = (skillMd: string): string => skillMd.replace(NOTE_ON_DISK, "");

/**
 * Sent each turn to every agent but Claude. Empty for a thread without skills, unless it had some.
 * A skill that waits to be asked for is not in it: the message that picks it says how to read it.
 */
export function skillsIndex(input: {
  readonly skills: Skills;
  readonly propose: boolean;
  readonly ended?: boolean;
  readonly changed?: ReadonlyArray<string>;
  /** Nothing is put into worktrees there, and a shell does not run `.sh` files by itself. */
  readonly windows?: boolean;
}): string {
  if (input.skills.length === 0) {
    return input.ended === true
      ? "This thread has no managed skills any more. Don't follow one that was listed or read earlier."
      : "";
  }
  const { lines } = listSkillsForAgents(input.skills.filter(({ mode }) => mode === "listed"));
  const head = `## Managed skills

Written for this project by its people. This is the current list and replaces any earlier one. Before work that one fits, read it with \`skill_read\` and follow it (not among your tools? Find it with \`tool_search\`). Once is enough until its version here changes: then read it again. In a message, \`$moorage:name\` picks one.`;
  // Not in the list, but a message may have picked one before.
  const alsoChanged = input.skills
    .filter((skill) => skill.mode === "on_request" && input.changed?.includes(skill.name))
    .slice(0, 10)
    .map((skill) => `\`${skill.name}\` (v${skill.rev})`)
    .join(", ");
  const foot = `Their files are read-only copies${
    input.windows === true
      ? ". Run their `.sh` files with Git Bash, by a path with forward slashes."
      : ", also under `.agents/skills/moorage-*`."
  }${
    alsoChanged === "" ? "" : ` Changed, so read again if you did before: ${alsoChanged}.`
  }${input.propose ? " Suggest a change or a new skill with `skill_propose`." : ""}`;
  return `${head}\n${lines.length === 0 ? "" : `\n${lines.join("\n")}\n`}\n${foot}`;
}

/**
 * Claude gets the skills from its plugin, and Claude Code tells a running conversation of a new one or
 * a new description by itself. It never says that a skill is gone, or that only its text changed.
 */
export function claudeSkillsNote(
  { skills, ended, changed }: Pick<McpProviderSessionMoorageSkills, "skills" | "ended" | "changed">,
  /** What a process goes on with that may not be replaced yet. Its plugin stays as it is. */
  held?: Skills,
): string {
  const named = ({ name }: { readonly name: string }) => `\`${MANAGED_SKILL_PREFIX}${name}\``;
  const versioned = (skill: Skills[number]) => `${named(skill)} (now version ${skill.rev})`;
  const heldRev = new Map(held?.map(({ name, rev }) => [name, rev]));
  const stale = skills.filter(({ name, rev }) => (heldRev.get(name) ?? rev) !== rev).map(versioned);
  const added =
    held === undefined
      ? []
      : skills
          .filter(({ name, mode }) => mode === "listed" && !heldRev.has(name))
          .map((skill) => `${named(skill)} (${skillDescriptionForAgents(skill.description)})`);
  const newer = skills
    .filter(({ name, rev }) => changed.includes(name) && (heldRev.get(name) ?? rev) === rev)
    .map(versioned);
  return [
    !ended
      ? ""
      : skills.length === 0
        ? "This conversation has no managed skills any more. Don't use a `moorage:` skill named earlier."
        : `The managed skills of this conversation are now ${skills.map(named).join(", ")}. Any other \`moorage:\` skill named earlier has ended: don't use it.`,
    newer.length === 0
      ? ""
      : `Changed since you could have read it: ${newer.join(", ")}. What you read of it before is out of date, and so is its folder. Load it again before you use it.`,
    stale.length === 0
      ? ""
      : `Changed, but loading it still gives you the old version: ${stale.join(", ")}. Read it with \`skill_read\` instead before you use it.`,
    added.length === 0
      ? ""
      : `New, and for now only there through \`skill_read\`: ${added.join(", ")}.`,
  ]
    .filter((part) => part !== "")
    .join(" ");
}

const CLAUDE_TOOLS = ["skill_list", "skill_read", "skill_propose", "skill_decide"];

/** For Claude's system prompt, which defers MCP tools behind ToolSearch. */
export const claudeSkillsRule = (propose: boolean): string =>
  `## Managed skills

Skills named \`moorage:<name>\` are written for this project by its people. Their files are read-only copies; \`skill_read\` reads one.${propose ? " Suggest a change or a new skill with `skill_propose`." : ""} Load the tools with ToolSearch \`select:${CLAUDE_TOOLS.slice(
    0,
    propose ? 4 : 2,
  )
    .map((tool) => `mcp__t3-code__${tool}`)
    .join(",")}\`.`;

/**
 * Asks the agent to read the managed skills a message picks. `$moorage:<name>` stays as typed: under
 * the bare name an agent can find another skill, one of the repository or the person.
 */
export function withPickedSkills(
  text: string,
  input: {
    /** What the agent loads by that very name, as Claude does from its plugin. */
    readonly loaded: ReadonlySet<string>;
    /** Where the user's own words start; earlier text is history. */
    readonly from?: number | undefined;
  },
): string {
  const picked = new Set<string>();
  for (const [, , mention = ""] of text.slice(input.from ?? 0).matchAll(SKILL_MENTION_PATTERN)) {
    if (!mention.startsWith(MANAGED_SKILL_PREFIX)) continue;
    const name = mention.slice(MANAGED_SKILL_PREFIX.length);
    if (!input.loaded.has(name)) picked.add(name);
  }
  if (picked.size === 0) return text;
  const names = [...picked].map((name) => `\`${name}\``).join(", ");
  return `${text}\n\nThe user picked the managed skill${picked.size === 1 ? "" : "s"} ${names} here. Before anything else, read ${picked.size === 1 ? "it" : "each"} with \`skill_read\` and follow it.`;
}
