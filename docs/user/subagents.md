# Subagents and delegation

For parallel edits, ask the agent to delegate each task in a separate Git worktree. **Uncommitted edits stay behind.** Without isolation, agents can edit the same files.

- **Same project**. The worktree starts at the parent thread's commit. Commit any required edits first.
- **Another project on the same machine**. The task runs in that project's folder, or in a worktree from its default branch. Moving the parent to another project leaves the task where it is. Deleting the parent or removing its project also deletes the task.
- **[Linked machine](./remote-access.md#link-another-environment)**. The worktree uses the target project's remote default branch when available. If it needs changes from your feature branch, give the agent a patch or a commit it can fetch.

Use `@` to suggest another model. A delegated agent can't exceed the parent's [permissions](./permission-modes.md).

Expand the work duration or tap the mobile agent count. Open a delegated thread to send instructions or approve work. Provider-native agents are read-only here. Message their parent instead.

Stopping the parent also stops delegated work. Finish or cancel it before archiving. Ask the parent to [watch PRs](./source-control.md#linked-pull-requests-and-watching).

## Hand work over with `/delegate`

Type `/delegate` (or `/d` and a space) anywhere in a message, then how many (your last number if you leave it out), a model, an account or an effort in any order, such as `/delegate 5 opus high`, and press Enter. Your choice becomes a chip in the message; on the web and desktop, press it to change the number, effort, model or account. Type `any` to let the app pick an account with room for each subagent. If the thread's own account is used up, the message box says so and when it is back, because its agent may be unable to start anyone until then.

After you send it, a line under the message says how many subagents started and finished. Select it to list them. If fewer started than you asked for, **Ask for … more** writes a follow-up into the message box for you to send.
