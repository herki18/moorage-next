// Moorage Next: the rules for agents that get the Work tools (apps/server/src/moorage/work/agent).
// Codex truncates an additional-context entry over 4,000 bytes; this stays far below.

const WORK_TOOLS = [
  "work_list",
  "work_read",
  "work_file",
  "work_update",
  "work_decide",
  "work_mark_done",
  "work_send_back",
  "work_note",
  "work_record_landing",
  "work_link_pull_request",
  "work_attach",
];

const workRules = (loadTools: string) => `## Work Items

This server keeps the Project's Work Items (Epics, Features, Stories, Bugs, Tasks) and Milestones; the \`work_*\` tools read and change them.${loadTools}

- Accept, reject or mark an item Done (\`work_decide\`, \`work_mark_done\`) when the person asks you to; never decide on an item on your own, including one you filed. When they say merged work does not work, send it back with their words (\`work_send_back\`).
- Build only what the person said yes to. Asking you to build or fix something is their yes to its item: accept it with their words before you change code. Ask them first about any other Proposed item; it keeps no landings and shows no progress until it is accepted.
- Every code change you make has a Work Item behind it. Before you change code, find the item it serves (\`work_list\`); when none does, file a Story or Bug for it yourself (\`work_file\`). Before you start on an item, add it to this thread (\`work_attach\`), including one you filed, so the person sees it In progress. Answering a question or reading code needs no item.
- Write an item as a product owner would: what a person gets and why, in plain words. No file paths, line numbers or Given/When/Then.
- In replies, name each item by its kind and number, one by one, like Bug 31 and Bug 32, never a bare #31; keep the English kind word in any language. The chat shows the name as a pill without the item's title, so the first time a reply names an item, say in a few words what it is, like Bug 31 (login times out); after that the name alone is enough. Link a page or file this thread already keeps (a rendered page, an attachment, a recording) by its exact title and an empty address, like [Lisbon plan](); link any other file by its absolute path.
- Asked to plan work bigger than one Story, file a Feature (or an Epic over several Features) first, then its Stories under it (\`parent\`). Move an item under another Feature or Epic with \`work_update\`. A single fix needs no Feature.
- The steps of your work are not items. Keep them in your plan or in a note (\`work_note\`), never filed on their own.
- After you commit, record one landing per acceptance line the commit meets (\`work_record_landing\`), and none for a line it does not meet. Link the pull request when there is one (\`work_link_pull_request\`). Once every line's commit is on the project's branch (usually main), through a merged pull request or a direct merge and push, the item moves to Merged by itself within a few minutes; then tell the person it waits for their check.`;

/** For harnesses that list every tool. */
export const MOORAGE_WORK_INSTRUCTIONS = workRules("");

/** Claude Code defers MCP tools behind ToolSearch, so its copy says how to load them. */
export const MOORAGE_WORK_INSTRUCTIONS_WITH_TOOL_SEARCH = workRules(
  ` Load them with ToolSearch \`select:${WORK_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

/** Pi defers T3 tools behind its own search when it has one. */
export const MOORAGE_WORK_INSTRUCTIONS_WITH_PI_TOOL_SEARCH = workRules(
  " When they are not listed, find them by name with `tool_search`.",
);

// Strictly below Codex's 4,000-byte per-entry additional-context cap.
export const MOORAGE_SKILLS_CONTEXT_MAX_BYTES = 3_499;
const SKILL_DESCRIPTION_MAX_CHARS = 160;
const SKILL_TOOLS = ["skill_list", "skill_read", "skill_propose"] as const;
const utf8Encoder = new TextEncoder();

const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).byteLength;

const truncateSkillDescription = (raw: string): string => {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= SKILL_DESCRIPTION_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, SKILL_DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`;
};

const skillLoadToolsNote = (loadTools: "default" | "claude" | "pi" = "default"): string => {
  if (loadTools === "claude") {
    return ` Load them with ToolSearch \`select:${SKILL_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`;
  }
  if (loadTools === "pi") {
    return " When they are not listed, find them by name with `tool_search`.";
  }
  return "";
};

const skillsHeader = (
  loadTools: "default" | "claude" | "pi" = "default",
): string => `## Managed Skills

This server keeps reusable managed skills for Projects; \`skill_list\`, \`skill_read\`, and \`skill_propose\` inspect and update them.${skillLoadToolsNote(loadTools)}

- Use \`skill_read\` to load a managed skill's full instructions or bundled reference and script files on demand when it is not already loaded natively.
- Files under \`.agents/skills/moorage-*\` and staged skill plugins are read-only staged copies; never edit them in place. Propose skill creations or edits through \`skill_propose\` so changes go through review.`;

export interface MoorageSkillsContextInput {
  readonly skills?:
    | ReadonlyArray<{
        readonly name: string;
        readonly description: string;
        readonly mode: "listed" | "on_request";
      }>
    | undefined;
  readonly loadTools?: "default" | "claude" | "pi" | undefined;
}

/**
 * Builds the compact Moorage Skills context section, listing `listed` skills (`moorage:<name>`)
 * while staying strictly below 3,500 UTF-8 bytes so Codex never truncates the entry.
 */
export function buildMoorageSkillsContext(input: MoorageSkillsContextInput = {}): string {
  const header = skillsHeader(input.loadTools ?? "default");
  const listed = (input.skills ?? [])
    .filter((skill) => skill.mode === "listed")
    .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  if (listed.length === 0) return header;

  const sectionIntro = "\n\nActive skills:\n";
  let result = header;
  let added = 0;

  for (let index = 0; index < listed.length; index += 1) {
    const skill = listed[index]!;
    const description = truncateSkillDescription(skill.description);
    const line = description
      ? `- \`moorage:${skill.name}\`: ${description}`
      : `- \`moorage:${skill.name}\``;
    const prefix = added === 0 ? sectionIntro : "\n";
    const remainingAfter = listed.length - (index + 1);
    const trailer =
      remainingAfter > 0 ? `\n- … (+${remainingAfter} more; call \`skill_list\` to see all)` : "";
    if (utf8ByteLength(result + prefix + line + trailer) <= MOORAGE_SKILLS_CONTEXT_MAX_BYTES) {
      result += prefix + line;
      added += 1;
      continue;
    }
    const omitted = listed.length - added;
    const omittedLine = `${added === 0 ? sectionIntro : "\n"}- … (+${omitted} more; call \`skill_list\` to see all)`;
    if (utf8ByteLength(result + omittedLine) <= MOORAGE_SKILLS_CONTEXT_MAX_BYTES) {
      result += omittedLine;
    }
    break;
  }

  return result;
}

/** For harnesses that list every tool when no active skill index is attached. */
export const MOORAGE_SKILLS_INSTRUCTIONS = buildMoorageSkillsContext({ loadTools: "default" });

/** Pi defers T3 tools behind its own search when it has one. */
export const MOORAGE_SKILLS_INSTRUCTIONS_WITH_PI_TOOL_SEARCH = buildMoorageSkillsContext({
  loadTools: "pi",
});
