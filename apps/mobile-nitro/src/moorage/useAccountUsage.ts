import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { useSyncExternalStore } from "react";

import { useThreadPicks } from "../features/modelPicker/ModelPicker.tsx";
import { environmentPresentations } from "../state/environments.ts";
import { preferencesAtom } from "../state/preferences.ts";
import { type AccountBadge, accountBadges, type UsageMark, usageMark } from "./accountUsage.tsx";

/** Which account the thread's selected model spends, and what's left on it, for the model chip. */
export function useSelectedAccount(ref: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): { readonly mark: UsageMark | null; readonly badge: AccountBadge | null } {
  const { config, selection } = useThreadPicks(ref);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  if (!selection) return { mark: null, badge: null };
  const read = accountUsageReader({
    presentations,
    environmentId: ref.environmentId,
    now: Date.parse(`${minute}:00Z`),
  });
  return {
    mark: usageMark(read(selection.instanceId, selection.model), showUsed),
    badge: accountBadges(config).get(selection.instanceId) ?? null,
  };
}
