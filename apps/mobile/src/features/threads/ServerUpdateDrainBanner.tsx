import { useAtomValue } from "@effect/atom-react";
import { isThreadWaitingForUpdateDrain } from "@t3tools/client-runtime/state/server";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type ThreadId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export function ServerUpdateDrainBanner({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const installNow = useAtomCommand(serverEnvironment.installUpdateNow, { reportFailure: false });
  const [installing, setInstalling] = useState(false);

  if (
    status === null ||
    status.availableVersion === null ||
    !isThreadWaitingForUpdateDrain(status, threadId)
  ) {
    return null;
  }

  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const canUpdate =
    !AsyncResult.isFailure(sessionResult) &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope);
  const runningCount = status.runningTurns.length + status.backgroundTasks.length;
  const targetVersion = status.availableVersion;

  async function handleInstallNow() {
    if (installing) return;
    setInstalling(true);
    await installNow({ environmentId, input: { targetVersion } });
    setInstalling(false);
  }

  return (
    <View className="flex-row items-center gap-3 rounded-2xl border border-border bg-card px-3.5 py-3">
      <View className="min-w-0 flex-1">
        <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
          {gt`Server updates after ${plural({ count: runningCount }, { one: part`${{ count: runningCount }} turn finishes`, other: part`${{ count: runningCount }} turns finish` })}`}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          <T>Your message will send on the new version</T>
        </Text>
      </View>
      <View className="flex-row gap-1.5">
        <Button
          label={gt`View`}
          tone="secondary"
          onPress={() => navigation.navigate("SettingsEnvironmentDetail", { environmentId })}
        />
        <Button
          label={gt`Install now`}
          tone="secondary"
          disabled={!canUpdate || installing}
          onPress={() => void handleInstallNow()}
        />
      </View>
    </View>
  );
}
