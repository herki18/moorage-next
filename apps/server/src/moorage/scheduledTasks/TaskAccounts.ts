import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ScheduledTask, ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import { accountInsteadOfTasks } from "@t3tools/shared/moorageTaskAccount";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import { LIMITS_TIMEOUT, usageHere } from "../delegation/accountsHere.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";

interface TaskAccountsService {
  /** Adds to each task its setting, and the account its last run used instead of its own. */
  readonly describe: (
    tasks: ReadonlyArray<ScheduledTask>,
  ) => Effect.Effect<ReadonlyArray<ScheduledTask>>;
  readonly save: (
    id: ScheduledTaskId,
    useAnotherAccount: boolean,
  ) => Effect.Effect<void, ScheduledTaskError>;
  readonly forget: (id: ScheduledTaskId) => Effect.Effect<void>;
  /**
   * What a run that starts its own thread runs on: the task's own selection, or with the setting on
   * and its account used up, the same model and options on another account. Notes which one.
   */
  readonly selectionFor: (task: ScheduledTask, startedAt: string) => Effect.Effect<ModelSelection>;
}

const notSaved = (taskId: ScheduledTaskId, cause?: unknown) =>
  new ScheduledTaskError({
    message: "Could not save whether the task may use another account.",
    taskId,
    ...(cause === undefined ? {} : { cause }),
  });

/** Scheduled tasks and the accounts they run on. Without its storage every task keeps its own. */
export class TaskAccounts extends Context.Reference<TaskAccountsService>(
  "t3/moorage/scheduledTasks/TaskAccounts",
  {
    defaultValue: () => ({
      describe: Effect.succeed,
      save: (id, useAnotherAccount) =>
        useAnotherAccount ? Effect.fail(notSaved(id)) : Effect.void,
      forget: () => Effect.void,
      selectionFor: (task) => Effect.succeed(task.modelSelection),
    }),
  },
) {}

interface Row {
  readonly task_id: ScheduledTaskId;
  readonly use_another: number;
  readonly ran_on: ProviderInstanceId | null;
  readonly ran_at: string | null;
}

const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const limitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;

  const accountInstead = Effect.fn("TaskAccounts.accountInstead")(function* (task: ScheduledTask) {
    yield* registry.refreshUsageLimits().pipe(Effect.timeoutOption(LIMITS_TIMEOUT));
    const providers = yield* registry.getProviders;
    return accountInsteadOfTasks(
      { providers, settings: yield* serverSettings.getSettings, managedPolicy: policy.summary },
      task.projectId,
      task.modelSelection,
      usageHere({
        providers,
        usageLimitSources: yield* limitSources.current,
        now: yield* Clock.currentTimeMillis,
      }),
    );
  });

  return TaskAccounts.of({
    describe: Effect.fn("TaskAccounts.describe")(function* (tasks) {
      const rows = yield* sql<Row>`SELECT * FROM scheduled_task_accounts`.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read which tasks may use another account", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
      const byTask = new Map(rows.map((row) => [row.task_id, row]));
      return tasks.map((task) => {
        const row = byTask.get(task.id);
        if (row === undefined) return task;
        return {
          ...task,
          ...(row.use_another === 1 ? { useAnotherAccount: true } : {}),
          ...(row.ran_on !== null && row.ran_at === task.lastRunAt
            ? { lastRunAccount: row.ran_on }
            : {}),
        };
      });
    }),
    save: Effect.fn("TaskAccounts.save")(function* (id, useAnotherAccount) {
      yield* (
        useAnotherAccount
          ? sql`
              INSERT INTO scheduled_task_accounts (task_id, use_another) VALUES (${id}, 1)
              ON CONFLICT (task_id) DO UPDATE SET use_another = 1
            `
          : sql`UPDATE scheduled_task_accounts SET use_another = 0 WHERE task_id = ${id}`
      ).pipe(Effect.mapError((cause) => notSaved(id, cause)));
    }),
    forget: Effect.fn("TaskAccounts.forget")(function* (id) {
      yield* sql`DELETE FROM scheduled_task_accounts WHERE task_id = ${id}`.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not forget a deleted task's account choice", { cause }),
        ),
      );
    }),
    selectionFor: Effect.fn("TaskAccounts.selectionFor")(
      function* (task, startedAt) {
        const allowed = yield* sql`
          SELECT 1 FROM scheduled_task_accounts WHERE task_id = ${task.id} AND use_another = 1
        `;
        if (allowed.length === 0) return task.modelSelection;
        const instanceId = yield* accountInstead(task);
        if (instanceId === null) return task.modelSelection;
        yield* sql`
          UPDATE scheduled_task_accounts SET ran_on = ${instanceId}, ran_at = ${startedAt}
          WHERE task_id = ${task.id}
        `;
        return { ...task.modelSelection, instanceId };
      },
      (effect, task) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not look for another account, so the task keeps its own", {
              taskId: task.id,
              cause,
            }).pipe(Effect.as(task.modelSelection)),
          ),
        ),
    ),
  });
});

export const layerWithDatabase = Layer.effect(TaskAccounts, make);

/** Where the storage does not open, Moorage Next's own layer says why; tasks go on without it. */
export const layer = layerWithDatabase.pipe(
  Layer.provide(MoorageDatabase.layer),
  Layer.catchCause(() => Layer.empty),
);
