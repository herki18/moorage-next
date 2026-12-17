import { useAtomValue } from "@effect/atom-react";
import { isThreadWaitingForUpdateDrain } from "@t3tools/client-runtime/state/server";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { RootRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ServerUpdateDrainBanner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(props.environmentId));
  const canMaintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const [installing, setInstalling] = useState(false);

  if (
    status === null ||
    status.availableVersion === null ||
    !isThreadWaitingForUpdateDrain(status, props.threadId)
  ) {
    return null;
  }

  const runningCount = status.runningTurns.length + status.backgroundTasks.length;
  const targetVersion = status.availableVersion;

  const handleInstallNow = async () => {
    if (installing) return;
    setInstalling(true);
    await runAtomCommand(appAtomRegistry, serverEnvironment.installUpdateNow, {
      environmentId: props.environmentId,
      input: { targetVersion },
    });
    setInstalling(false);
  };

  const openUpdateSettings = () => {
    navigation.navigate("Tabs", {
      screen: "SettingsTab",
      params: {
        screen: "Environment",
        params: { environmentId: props.environmentId },
        initial: false,
      },
    });
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 10,
        marginHorizontal: 12,
        marginBottom: 8,
        borderWidth: 1,
      }}
      style={{
        background: theme.screen,
        cornerRadius: 14,
        borderColor: theme.borderSubtle,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={13} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
          {m(
            msg`Server updates after ${plural({ count: runningCount }, { one: part`${{ count: runningCount }} turn finishes`, other: part`${{ count: runningCount }} turns finish` })}`,
          )}
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {m(msg("Your message will send on the new version"))}
        </Text>
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Pressable
          onPress={openUpdateSettings}
          layout={{ paddingHorizontal: 8, paddingVertical: 5 }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
            {m(msg("View"))}
          </Text>
        </Pressable>
        <Pressable
          onPress={!canMaintain || installing ? () => undefined : () => void handleInstallNow()}
          layout={{ paddingHorizontal: 8, paddingVertical: 5 }}
        >
          <Text
            fontSize={13}
            fontWeight="medium"
            color={!canMaintain || installing ? theme.tertiary : theme.primaryText}
          >
            {m(msg("Install now"))}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
