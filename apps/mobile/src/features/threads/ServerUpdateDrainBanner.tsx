import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isThreadWaitingForUpdateDrain } from "@t3tools/client-runtime/state/server";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type ThreadId,
  sessionGrantsScope,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Toast } from "../../components/ui/Toast";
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
  const messages = useMessages();
  const navigation = useNavigation();
  const summary = useAtomValue(serverEnvironment.updateSummaryValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const installNow = useAtomCommand(serverEnvironment.installUpdateNow, { reportFailure: false });
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  if (
    summary === null ||
    summary.availableVersion === null ||
    !isThreadWaitingForUpdateDrain(summary, threadId)
  ) {
    return null;
  }

  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const canUpdate =
    !AsyncResult.isFailure(sessionResult) &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope);
  const runningCount = summary.runningCount;
  const targetVersion = summary.availableVersion;

  async function handleInstallNow() {
    if (installing) return;
    setInstalling(true);
    setInstallError(null);
    const result = await installNow({ environmentId, input: { targetVersion } });
    setInstalling(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setInstallError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`Server update failed.`,
      );
    }
  }

  return (
    <View className="gap-2">
      {installError !== null ? (
        <Toast
          tone="danger"
          message={gt`Server update failed`}
          description={installError}
          onDismiss={() => setInstallError(null)}
        />
      ) : null}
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
    </View>
  );
}
