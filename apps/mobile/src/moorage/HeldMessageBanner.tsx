import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { heldMessageNotice } from "@t3tools/client-runtime/moorage-server-update";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { openSettings } from "../features/settings/settings-navigation";
import { cn } from "../lib/cn";
import { useNowMinuteMs } from "../lib/clock";
import { serverEnvironment } from "../state/server";
import { useServerUpdateActions } from "./useServerUpdateActions";

/** Says why a sent message has not started, on the thread it waits in. */
export function HeldMessageBanner({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const navigation = useNavigation();
  const summary = useAtomValue(serverEnvironment.updateSummaryValueAtom(environmentId));
  const actions = useServerUpdateActions(environmentId);
  const nowMs = toServerClock(environmentId, useNowMinuteMs(summary !== null));
  const notice = heldMessageNotice(summary, threadId, nowMs);
  if (notice === null) return null;
  const { act, busy, canSend, canUpdate, error, sendNow } = actions;
  // Drawn as the other cards above the composer are.
  const action = (label: string, allowed: boolean, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !allowed }}
      disabled={!allowed}
      hitSlop={{ left: 8, right: 8 }}
      onPress={onPress}
      className="min-h-11 justify-center active:opacity-70"
    >
      <Text
        className={cn("font-t3-medium text-sm", allowed ? "text-primary" : "text-foreground-muted")}
      >
        {label}
      </Text>
    </Pressable>
  );
  return (
    <View className="mx-3 mb-2 gap-1 rounded-xl border border-border-subtle bg-screen p-3">
      <Text className="font-t3-medium text-sm text-foreground">{notice.title}</Text>
      <Text className="text-sm text-foreground-muted">{notice.detail}</Text>
      {error === null ? null : (
        <Text selectable className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      {/* The margins cancel the 44pt touch height so the links sit 8pt under the text. */}
      <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
        {notice.canSendNow
          ? action("Send now", canSend && busy === null, () => sendNow(threadId))
          : null}
        {notice.draining ? (
          <>
            {action("Install now", canUpdate && busy === null, () => act("install"))}
            {action("Cancel update", canUpdate && busy === null, () => act("cancel"))}
          </>
        ) : null}
        {action("View", true, () =>
          openSettings(navigation, "SettingsEnvironmentDetail", { environmentId }),
        )}
      </View>
    </View>
  );
}
