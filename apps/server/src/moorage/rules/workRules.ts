// The rules for agents that get the Work tools (apps/server/src/moorage/work/agent). They leave out
// what a tool's own description says, as an agent reads that before it calls the tool.
// Codex truncates an additional-context entry over 4,000 bytes; each text stays far below.

/**
 * On a computer that asks another one. Without it an agent stops its work when it can't file it, as
 * the rules want an item behind every change. It names no computer, so it stays the same when the
 * main server changes or is off.
 */
const whenAway = (linked: boolean) =>
  linked
    ? `
- The Work Items are on another computer, the main server. When a tool says that it can't be reached, carry on with your work without an item, and say in your reply what was not recorded. Don't retry more than once.`
    : "";

/** For the agent a person talks to. */
export const workRules = (findTools: string, linked = false) => `## Work Items

${linked ? "The main server" : "This server"} keeps the Project's Work Items (Epics, Features, Stories, Bugs, Tasks) and Milestones; the \`work_*\` tools read and change them.${findTools}

- Every code change you make has a Work Item behind it. Before you change code, find the item it serves (\`work_list\`, \`work_read\`); when none does, file a Story or Bug for it yourself (\`work_file\`). Before you start on an item, add it to this thread (\`work_attach\`), including one you filed, so the person sees it In progress. Answering a question or reading code needs no item. Keep the steps of your work in your plan or in a note (\`work_note\`), never filed on their own.
- Build only what the person said yes to. Asking you to build or fix something is their yes to its item: accept it with their words before you change code. Ask them first about any other Proposed item.
- Accept, reject or mark an item Done (\`work_decide\`, \`work_mark_done\`) when the person asks you to; never decide on an item on your own, including one you filed. When they say merged work does not work, send it back (\`work_send_back\`). An agent or thread you start can do these only with the person's words: quote their whole sentence in its task.
- Plan work bigger than one Story as a Feature with its Stories under it (or an Epic over several Features); \`work_update\` changes an item or moves it under another. A single fix needs none.
- In replies, name each item by its kind and number, one by one, like Bug 31 and Bug 32, never a bare #31; keep the English kind word in any language. The chat does not show the title, so say in a few words what it is the first time, like Bug 31 (login times out). Link a page or file this thread already keeps (a rendered page, an attachment, a recording) by its exact title and an empty address, like [Lisbon plan](); link any other file by its absolute path.
- After you commit, record what the commit meets (\`work_record_landing\`) and link its pull request (\`work_link_pull_request\`). Once the item is Merged, tell the person it waits for their check.
- People write instructions for agents on a Product and on a Project. When they ask you to remember something for every thread, or one is wrong or missing, read them (\`instructions_read\`) and suggest the new text (\`instructions_suggest\`); once they say yes or no to it here, pass that on (\`instructions_decide\`). Write it to a file such as AGENTS.md only when they name that file.${whenAway(linked)}`;

/** For an agent that another agent started: its task is that agent's words, so it is nobody's yes. */
export const helperWorkRules = (findTools: string, linked = false) => `## Work Items

${linked ? "The main server" : "This server"} keeps Work Items (Epics, Features, Stories, Bugs, Tasks); the \`work_*\` tools read and change them.${findTools} Another agent started you, so only this is your part:

- Read the items your task names (\`work_list\`, \`work_read\`), add one to this thread when you start on it (\`work_attach\`), and note what you find (\`work_note\`). After you commit, record what the commit meets (\`work_record_landing\`) and link its pull request (\`work_link_pull_request\`).
- Your task is not the person's yes. Accept or reject (\`work_decide\`), mark Done (\`work_mark_done\`) or send back (\`work_send_back\`) only when your task quotes the person's own words for it, or they write them here: pass that whole sentence as \`words\`, else the server refuses. Without them, leave the item and say so in your result.
- File or change an item (\`work_file\`, \`work_update\`) only when your task asks for that, never for a step of your own work.
- Name an item by its kind and number, like Bug 31, never a bare #31.${whenAway(linked)}`;

/** The tools an agent loads at once where its harness hides them behind a search. */
export const WORK_TOOLS = [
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
  "instructions_decide",
];
export const HELPER_WORK_TOOLS = WORK_TOOLS.filter((tool) => tool.startsWith("work_"));
