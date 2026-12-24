import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { createMoorageThreadFoldersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-thread-folders";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { threadEnvironment } from "../state/threads.ts";

/** Each computer answers for its own threads' folders. */
export const threadFoldersEnvironment =
  createMoorageThreadFoldersEnvironmentAtoms(connectionAtomRuntime);

/**
 * Starts a thread's agent in its folder although setup failed: the server skips setup on
 * the next retry of `runId`, which this then runs.
 */
export async function startAnyway(environmentId: EnvironmentId, threadId: ThreadId, runId: RunId) {
  const marked = await runAtomCommand(appAtomRegistry, threadFoldersEnvironment.startAnyway, {
    environmentId,
    input: { threadId },
  });
  if (marked._tag !== "Success") return;
  await runAtomCommand(appAtomRegistry, threadEnvironment.retryWorkspacePreparation, {
    environmentId,
    input: { threadId, runId },
  });
}
