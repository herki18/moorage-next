/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { heldMessageNotice } from "@t3tools/client-runtime/moorage-server-update";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { openSettings } from "../features/settings/settings-navigation";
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
  return (
    <View className="gap-2.5 rounded-2xl border border-border bg-card px-3.5 py-3">
      <View className="gap-0.5">
        <Text className="font-t3-medium text-sm text-foreground">{notice.title}</Text>
        <Text className="text-xs text-foreground-muted">{notice.detail}</Text>
        {error === null ? null : (
          <Text selectable className="text-xs text-danger-foreground">
            {error}
          </Text>
        )}
      </View>
      <View className="flex-row flex-wrap gap-2">
        {notice.canSendNow ? (
          <Button
            size="compact"
            label="Send now"
            disabled={!canSend || busy !== null}
            onPress={() => sendNow(threadId)}
          />
        ) : null}
        {notice.draining ? (
          <>
            <Button
              size="compact"
              label="Install now"
              disabled={!canUpdate || busy !== null}
              onPress={() => act("install")}
            />
            <Button
              size="compact"
              label="Cancel update"
              disabled={!canUpdate || busy !== null}
              onPress={() => act("cancel")}
            />
          </>
        ) : null}
        <Button
          size="compact"
          label="View"
          onPress={() => openSettings(navigation, "SettingsEnvironmentDetail", { environmentId })}
        />
      </View>
    </View>
  );
}
