import { useAtomValue } from "@effect/atom-react";
import {
  accountUsedUpText,
  formatAccountBack,
  lastRunAccountText,
  OTHER_ACCOUNT_DETAIL,
  OTHER_ACCOUNT_LABEL,
  taskAccountNotes,
} from "@t3tools/client-runtime/moorage-task-accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { ThemedSwitch } from "../components/ui/ThemedSwitch";
import { useScheduledTaskThread } from "../features/settings/scheduled-task-editor";
import { environmentPresentations } from "../state/presentation";

/** In a task's row: that its account isn't back in time, and which other one its last run used. */
export function TaskAccountNotes(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly now: number;
}) {
  const { environmentId, task, now } = props;
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const thread = useScheduledTaskThread(environmentId, task.threadId);
  const { usedUpUntil, lastRunAccount } = taskAccountNotes({
    presentations,
    environmentId,
    task,
    threadSelection: thread?.modelSelection ?? null,
    now,
  });
  return (
    <>
      {lastRunAccount ? (
        <Text className="text-sm text-foreground-muted" numberOfLines={1}>
          {lastRunAccountText(lastRunAccount, m)}
        </Text>
      ) : null}
      {usedUpUntil ? (
        <Text className="text-sm text-warning-foreground" numberOfLines={2}>
          {accountUsedUpText(formatAccountBack(usedUpUntil, now), m)}
        </Text>
      ) : null}
    </>
  );
}

export function OtherAccountRow(props: {
  readonly value: boolean;
  readonly onValueChange: (value: boolean) => void;
}) {
  const m = useMessages();
  const label = m(OTHER_ACCOUNT_LABEL);
  return (
    <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
      <View className="min-w-0 flex-1 gap-1">
        <Text textRole="body" className="text-foreground">
          {label}
        </Text>
        <Text className="text-sm text-foreground-muted">{m(OTHER_ACCOUNT_DETAIL)}</Text>
      </View>
      <ThemedSwitch
        accessibilityLabel={label}
        value={props.value}
        onValueChange={props.onValueChange}
      />
    </View>
  );
}
