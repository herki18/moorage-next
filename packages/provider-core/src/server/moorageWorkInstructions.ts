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
  "instructions_read",
  "instructions_suggest",
];

const workRules = (loadTools: string) => `## Work Items

This server keeps the Project's Work Items (Epics, Features, Stories, Bugs, Tasks) and Milestones; the \`work_*\` tools read and change them.${loadTools}

- Accept, reject or mark an item Done (\`work_decide\`, \`work_mark_done\`) when the person asks you to; never decide on an item on your own, including one you filed. When they say merged work does not work, send it back with their words (\`work_send_back\`).
- Build only what the person said yes to. Asking you to build or fix something is their yes to its item: accept it with their words before you change code. Ask them first about any other Proposed item; it keeps no landings and shows no progress until it is accepted.
- Every code change you make has a Work Item behind it. Before you change code, find the item it serves (\`work_list\`); when none does, file a Story or Bug for it yourself (\`work_file\`). Before you start on an item, add it to this thread (\`work_attach\`), including one you filed, so the person sees it In progress. Answering a question or reading code needs no item.
- Write an item as a product owner would: what a person gets and why, in plain words. No file paths, line numbers or Given/When/Then.
- In replies, name each item by its kind and number, one by one, like Bug 31 and Bug 32, never a bare #31; keep the English kind word in any language. The chat shows the name as a pill without the item's title, so the first time a reply names an item, say in a few words what it is, like Bug 31 (login times out); after that the name alone is enough. Link a page or file this thread already keeps (a rendered page, an attachment, a recording) by its exact title and an empty address, like [Lisbon plan](); link any other file by its absolute path.
- Asked to plan work bigger than one Story, file a Feature (or an Epic over several Features) first, then its Stories under it (\`parent\`). Move an item under another Feature or Epic with \`work_update\`. A single fix needs no Feature.
- People write instructions for agents on a Product and on a Project. When they ask you to remember something for every thread, or you find one that is wrong or missing, read them (\`instructions_read\`) and suggest the new text (\`instructions_suggest\`); it counts once they approve it. Write it to a file such as AGENTS.md only when they name that file.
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
