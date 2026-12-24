import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { freshFoldersServed } from "@t3tools/client-runtime/moorage-fresh-folders";
import { createMoorageFreshFoldersEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-fresh-folders";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentServerConfig } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

/** Each computer answers for its own fresh folders. */
const freshFoldersEnvironment = createMoorageFreshFoldersEnvironmentAtoms(connectionAtomRuntime);

/**
 * Starts a thread's agent in its folder although setup failed: the server skips setup on the next
 * retry, which this then runs. Null while no failed preparation can be retried.
 */
export function useStartAnyway(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null,
  retryRunId: RunId | null,
): (() => void) | null {
  const startAnyway = useAtomCommand(freshFoldersEnvironment.startAnyway, "start anyway");
  const retry = useAtomCommand(threadEnvironment.retryWorkspacePreparation, "retry setup");
  const config = useEnvironmentServerConfig(thread?.environmentId ?? null);
  if (thread === null || retryRunId === null || !freshFoldersServed(config)) return null;
  return () =>
    void startAnyway({ environmentId: thread.environmentId, input: { threadId: thread.id } }).then(
      (marked) =>
        marked._tag === "Success"
          ? retry({
              environmentId: thread.environmentId,
              input: { threadId: thread.id, runId: retryRunId },
            })
          : undefined,
    );
}
