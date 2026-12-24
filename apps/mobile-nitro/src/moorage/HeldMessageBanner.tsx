import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { heldMessageNotice } from "@t3tools/client-runtime/moorage-server-update";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import type { RootRoutes } from "../routes.ts";
import { serverEnvironment } from "../state/server.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { useMinuteMs, useServerUpdateActions } from "./useServerUpdateActions.ts";

/** Says why a sent message has not started, on the thread it waits in. */
export function HeldMessageBanner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
  const summary = useAtomValue(serverEnvironment.updateSummaryValueAtom(environmentId));
  const { act, busy, canSend, canUpdate, error, sendNow } = useServerUpdateActions(environmentId);
  const notice = heldMessageNotice(summary, threadId, toServerClock(environmentId, useMinuteMs()));
  if (notice === null) return null;
  const button = (label: string, allowed: boolean, onPress: () => void) => (
    <Pressable
      onPress={allowed ? onPress : () => undefined}
      layout={{ paddingRight: 16, paddingVertical: 8 }}
    >
      <Text fontSize={14} fontWeight="medium" color={allowed ? theme.primaryText : theme.tertiary}>
        {label}
      </Text>
    </Pressable>
  );
  return (
    <View
      layout={{
        flexDirection: "column",
        gap: 4,
        paddingHorizontal: 14,
        paddingVertical: 10,
        marginHorizontal: 12,
        marginBottom: 8,
        borderWidth: 1,
      }}
      style={{ background: theme.screen, cornerRadius: 14, borderColor: theme.borderSubtle }}
    >
      <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
        {notice.title}
      </Text>
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {notice.detail}
      </Text>
      {error === null ? null : (
        <Text fontSize={12} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
        {notice.canSendNow
          ? button("Send now", canSend && busy === null, () => sendNow(threadId))
          : null}
        {notice.draining ? (
          <>
            {button("Install now", canUpdate && busy === null, () => act("install"))}
            {button("Cancel update", canUpdate && busy === null, () => act("cancel"))}
          </>
        ) : null}
        {button("View", true, () =>
          navigation.navigate("Tabs", {
            screen: "SettingsTab",
            params: { screen: "Environment", params: { environmentId }, initial: false },
          }),
        )}
      </View>
    </View>
  );
}
