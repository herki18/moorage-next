import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isThreadWaitingForUpdateDrain } from "@t3tools/client-runtime/state/server";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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

import { m as mNow, useMessages } from "../../i18n/messages.ts";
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
  const summary = useAtomValue(serverEnvironment.updateSummaryValueAtom(props.environmentId));
  const canMaintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  if (
    summary === null ||
    summary.availableVersion === null ||
    !isThreadWaitingForUpdateDrain(summary, props.threadId)
  ) {
    return null;
  }

  const runningCount = summary.runningCount;
  const targetVersion = summary.availableVersion;

  const handleInstallNow = async () => {
    if (installing) return;
    setInstalling(true);
    setInstallError(null);
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.installUpdateNow, {
      environmentId: props.environmentId,
      input: { targetVersion },
    });
    setInstalling(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setInstallError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, mNow) ?? failure.message)
          : mNow(msg("Server update failed.")),
      );
    }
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
        flexDirection: "column",
        gap: 6,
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
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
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
      {installError === null ? null : (
        <Text fontSize={12} color={theme.danger}>
          {installError}
        </Text>
      )}
    </View>
  );
}
