import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as ThreadInstructions from "./ThreadInstructions.ts";

/**
 * The folders RuntimePolicy reads a thread's instructions by for its next turn. Null for a thread
 * that is gone, and for a provider's own subagent, which nobody sends a next message.
 */
export const makeThreadPlace = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  return Effect.fn("moorage.threadPlace")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || isProviderNativeSubagentThread(thread)) return null;
    const root =
      thread.worktreePath ??
      Option.getOrUndefined(yield* projects.get(thread.projectId))?.workspaceRoot;
    const { folders } = yield* workspaceFolders
      .forThread({ projectId: thread.projectId, worktreePath: thread.worktreePath })
      .pipe(Effect.orElseSucceed(() => ({ folders: [] })));
    return {
      threadId,
      forkedFrom: ThreadInstructions.forkedFrom(thread),
      folders: [...(root === undefined ? [] : [root]), ...folders.map(({ path }) => path)],
    };
  });
});
