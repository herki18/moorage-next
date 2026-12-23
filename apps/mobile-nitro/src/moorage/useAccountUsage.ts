import { minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";

import { useThreadPicks } from "../features/modelPicker/ModelPicker.tsx";
import { accountUsageFromConfig, type UsageMark, usageMark } from "./accountUsage.tsx";

/** What's left on the account the thread's selected model spends, for the model chip. */
export function useSelectedAccountUsageMark(ref: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): UsageMark | null {
  const { config, selection } = useThreadPicks(ref);
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  if (!selection) return null;
  return usageMark(
    accountUsageFromConfig(
      config,
      selection.instanceId,
      selection.model,
      Date.parse(`${minute}:00Z`),
    ),
  );
}
