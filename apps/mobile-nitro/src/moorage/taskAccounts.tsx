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
import { Text, View } from "nitro-ui-renderer";

import { useScheduledTaskThread } from "../features/settings/ScheduledTaskPickers.tsx";
import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { Switch } from "../ui/Switch.tsx";
import { useTheme } from "../ui/theme.ts";

/** In a task's row: that its account isn't back in time, and which other one its last run used. */
export function TaskAccountNotes(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly now: number;
}) {
  const { environmentId, task, now } = props;
  const m = useMessages();
  const theme = useTheme();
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
        <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
          {lastRunAccountText(lastRunAccount, m)}
        </Text>
      ) : null}
      {usedUpUntil ? (
        <Text fontSize={14} color={theme.warning} numberOfLines={2}>
          {accountUsedUpText(formatAccountBack(usedUpUntil, now), m)}
        </Text>
      ) : null}
    </>
  );
}

export function OtherAccountRow(props: {
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const label = m(OTHER_ACCOUNT_LABEL);
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={0}>
          {label}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(OTHER_ACCOUNT_DETAIL)}
        </Text>
      </View>
      <Switch
        value={props.value}
        disabled={props.disabled}
        accessibilityTitle={label}
        onChange={props.onChange}
      />
    </View>
  );
}
