import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { useSyncExternalStore } from "react";
import { View } from "nitro-ui-renderer";

import type { useModelSummary } from "../features/modelPicker/ModelPicker.tsx";
import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { preferencesAtom } from "../state/preferences.ts";
import { spokenUsage, UsageBar, usageMark } from "./accountUsage.tsx";

export interface ModelChipUsage {
  /** What the shown model runs on, whose usage the chip draws. */
  readonly selection: ModelSelection | null;
  readonly onLongPress: (() => void) | undefined;
}

/** What's left on the account the composer's model runs on: a bar in its chip, and its words. */
export function useModelChipUsage(
  environmentId: EnvironmentId,
  { selection, onLongPress }: ModelChipUsage,
  { driver, badge }: ReturnType<typeof useModelSummary>,
  title: string,
) {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const minute = useSyncExternalStore(
    minuteTick.subscribe,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  const now = Date.parse(`${minute}:00Z`);
  const usage = selection
    ? accountUsageReader({ presentations, environmentId, now })(
        selection.instanceId,
        selection.model,
      )
    : null;
  const badged = badge?.showBadge === true;
  const press: { readonly onLongPress?: () => void; readonly accessibilityTitle?: string } = {
    ...(onLongPress ? { onLongPress } : {}),
    accessibilityTitle: [
      title,
      badged ? badge.displayName : null,
      spokenUsage(usage, now, showUsed, m),
    ]
      .filter(Boolean)
      .join(", "),
  };
  return {
    press,
    bar:
      driver === null ? null : (
        // Under the 16 pt logo, 3 pt below it in the 44 pt chip, and clear of the account's
        // initials, which overlap the logo's right edge.
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", left: 6, bottom: 11, height: 3, width: badged ? 11 : 16 }}
        >
          <UsageBar mark={usageMark(usage, showUsed)} driver={driver} inset={0} bottom={0} />
        </View>
      ),
  };
}
