import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { useSyncExternalStore } from "react";

import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { preferencesAtom } from "../state/preferences.ts";
import { spokenUsage, type UsageMark, usageMark } from "./accountUsage.tsx";

/** What's left on the account a model runs on, for the model chip. */
export function useSelectedAccountUsage(
  environmentId: EnvironmentId,
  selection: ModelSelection | null,
): {
  readonly mark: UsageMark | null;
  /** What's left, for a screen reader. */
  readonly spoken: string | null;
} {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  if (!selection) return { mark: null, spoken: null };
  const now = Date.parse(`${minute}:00Z`);
  const read = accountUsageReader({
    presentations,
    environmentId,
    now,
  });
  const usage = read(selection.instanceId, selection.model);
  return {
    mark: usageMark(usage, showUsed),
    spoken: spokenUsage(usage, now, showUsed, m),
  };
}
