import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ScheduledTask,
  scheduledTaskThreadMode,
  type ScheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ModelListSource } from "@t3tools/shared/listedModels";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { accountInsteadOfTasks, otherTaskAccounts } from "@t3tools/shared/moorageTaskAccount";
import * as DateTime from "effect/DateTime";
import { type M as MessageResolver, msg } from "gt-i18n";

import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

export const OTHER_ACCOUNT_LABEL = msg("Use another account when this one is used up");
export const OTHER_ACCOUNT_DETAIL = msg(
  "Picks the account of the same provider with the most left.",
);

export const accountUsedUpText = (time: string, resolve: MessageResolver) =>
  resolve(msg`Account used up until ${{ time }}`);

export const lastRunAccountText = (account: string, resolve: MessageResolver) =>
  resolve(msg`Last run used ${{ account }}`);

/** Whether a task's form shows the choice: where it can help, or to turn it off again. */
export function offersOtherAccount(
  source: ModelListSource | null,
  /** The server's `moorageTaskAccounts`. */
  supported: boolean | undefined,
  draft: {
    readonly threadMode: ScheduledTaskThreadMode;
    readonly useAnotherAccount: boolean;
    readonly projectId: ProjectId | null;
    readonly modelSelection: Pick<ModelSelection, "instanceId" | "model"> | null;
  },
  saved: ScheduledTask | null,
): boolean {
  if (supported !== true || draft.threadMode !== "new_thread") return false;
  if (draft.useAnotherAccount || saved?.useAnotherAccount === true) return true;
  return (
    source !== null &&
    draft.modelSelection !== null &&
    otherTaskAccounts(source, draft.projectId, draft.modelSelection).length > 0
  );
}

export interface TaskAccountNotes {
  /** When the account is back, only if its next run comes before that and no other can take it. */
  readonly usedUpUntil: string | null;
  /** The account the last run used instead of the task's own, by its name. */
  readonly lastRunAccount: string | null;
}

/** What a row of the task list says about accounts. */
export function taskAccountNotes(input: {
  readonly presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly entry: { readonly target: { readonly label: string } };
      readonly serverConfig: ServerConfig | null;
    }
  >;
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  /** What the task's thread runs on, when it has one: its runs follow that and not the task. */
  readonly threadSelection: Pick<ModelSelection, "instanceId" | "model"> | null;
  readonly now: number;
}): TaskAccountNotes {
  const { presentations, environmentId, task, now } = input;
  const config = presentations.get(environmentId)?.serverConfig;
  if (!config) return { usedUpUntil: null, lastRunAccount: null };
  const ranOn = config.providers.find(({ instanceId }) => instanceId === task.lastRunAccount);
  const usedUpUntil = () => {
    const selection = task.threadId === null ? task.modelSelection : input.threadSelection;
    if (!task.enabled || task.blockedByPolicy || task.nextRunAt === null || selection === null) {
      return null;
    }
    const usage = accountUsageReader({ presentations, environmentId, now });
    const own = usage(selection.instanceId, selection.model);
    const back = own?.level === "out" ? own.tightest?.resetsAt : undefined;
    if (back === undefined || !(Date.parse(back) > Date.parse(task.nextRunAt))) return null;
    const movesOn =
      task.useAnotherAccount === true &&
      scheduledTaskThreadMode(task) === "new_thread" &&
      accountInsteadOfTasks(config, task.projectId, selection, usage) !== null;
    return movesOn ? null : back;
  };
  return {
    usedUpUntil: usedUpUntil(),
    lastRunAccount:
      task.lastRunAccount === undefined
        ? null
        : ranOn
          ? resolveProviderInstanceDisplayName(ranOn)
          : task.lastRunAccount,
  };
}

/** A coming time as the phone apps write it: with its weekday, or from a week on with its date. */
export function formatAccountBack(iso: string, now: number): string {
  const at = DateTime.toDate(DateTime.makeUnsafe(iso));
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (at.toDateString() === DateTime.toDate(DateTime.makeUnsafe(now)).toDateString())
    return at.toLocaleTimeString([], time);
  const isNear = at.getTime() - now < 6 * 24 * 60 * 60 * 1000;
  return at.toLocaleString(
    [],
    isNear ? { weekday: "short", ...time } : { month: "short", day: "numeric", ...time },
  );
}
