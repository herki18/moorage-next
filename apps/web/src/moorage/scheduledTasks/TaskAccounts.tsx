import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  accountUsedUpText,
  lastRunAccountText,
  OTHER_ACCOUNT_DETAIL,
  OTHER_ACCOUNT_LABEL,
  taskAccountNotes,
} from "@t3tools/client-runtime/moorage-task-accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { useMessages } from "gt-react";

import { Label } from "../../components/ui/label";
import { Switch } from "../../components/ui/switch";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadModelSelection } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { formatUpcomingTimestamp } from "../../timestampFormat";

/** In a task's row: that its account isn't back in time, and which other one its last run used. */
export function TaskAccountNotes(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  const { environmentId, task } = props;
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const threadSelection = useThreadModelSelection(
    task.threadId === null ? null : scopeThreadRef(environmentId, task.threadId),
  );
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { usedUpUntil, lastRunAccount } = taskAccountNotes({
    presentations,
    environmentId,
    task,
    threadSelection,
    now,
  });
  return (
    <>
      {lastRunAccount ? <span>{lastRunAccountText(lastRunAccount, m)}</span> : null}
      {usedUpUntil ? (
        <span className="text-warning-foreground">
          {accountUsedUpText(
            formatUpcomingTimestamp(usedUpUntil, timestampFormat, now, undefined, m),
            m,
          )}
        </span>
      ) : null}
    </>
  );
}

export function OtherAccountField(props: {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const m = useMessages();
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 space-y-1">
        <Label htmlFor="scheduled-task-other-account">{m(OTHER_ACCOUNT_LABEL)}</Label>
        <p id="scheduled-task-other-account-description" className="text-sm text-muted-foreground">
          {m(OTHER_ACCOUNT_DETAIL)}
        </p>
      </div>
      <Switch
        id="scheduled-task-other-account"
        aria-describedby="scheduled-task-other-account-description"
        checked={props.checked}
        onCheckedChange={props.onCheckedChange}
      />
    </div>
  );
}
