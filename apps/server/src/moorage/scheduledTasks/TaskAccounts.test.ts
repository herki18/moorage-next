import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../../testkit/ScheduledTaskHarness.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as TaskAccounts from "./TaskAccounts.ts";

const MODEL = "gpt-6";
const id = (name: string) => ProviderInstanceId.make(name);

function account(name: string, usedPercent: number, models = [MODEL]): ServerProvider {
  const checkedAt = "2026-12-24T10:00:00.000Z";
  return {
    instanceId: id(name),
    driver: ProviderDriverKind.make("codex"),
    displayName: name,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${name}@example.com` },
    checkedAt,
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: "2099-01-01T00:00:00.000Z",
        },
      ],
    },
  };
}

const TASK: ScheduledTaskUpsertInput = {
  title: "Nightly",
  prompt: "Check it",
  enabled: false,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: ProjectId.make("project:test"),
  threadMode: "new_thread",
  workspaceStrategy: { type: "root" },
  modelSelection: {
    instanceId: id("codex"),
    model: MODEL,
    options: [{ id: "effort", value: "high" }],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
};

/** Saves a task, runs it once, and says what its thread was started on. */
const runOnce = Effect.fnUntraced(function* (input: {
  readonly cached: ReadonlyArray<ServerProvider>;
  /** What a refresh of the limits brings; the cached ones when it changes nothing. */
  readonly fresh?: ReadonlyArray<ServerProvider>;
  readonly task?: Partial<ScheduledTaskUpsertInput>;
}) {
  let providers = input.cached;
  let refreshes = 0;
  const launched: Array<ScheduledTaskUpsertInput["modelSelection"]> = [];
  const layerRegistry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(Effect.service(ProviderRegistry.ProviderRegistry), (empty) => ({
      ...empty,
      getProviders: Effect.sync(() => providers),
      refreshUsageLimits: () =>
        Effect.sync(() => {
          refreshes += 1;
          providers = input.fresh ?? providers;
        }),
    })),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
  const layerAccounts = TaskAccounts.layerWithDatabase.pipe(
    Layer.provide(
      Layer.mergeAll(
        MoorageDatabase.layerMemory,
        layerRegistry,
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            ["low", "half", "old", "off", "other"].map((name) => [
              id(name),
              { driver: "codex", enabled: true },
            ]),
          ),
          projectSettingsOverrides: {
            [TASK.projectId]: { providerInstances: { [id("off")]: { enabled: false } } },
          },
        }),
        ManagedPolicy.layerTest(),
        Layer.succeed(UsageLimitSources.UsageLimitSources, {
          current: Effect.succeed([]),
          streamChanges: Stream.empty,
          refresh: Effect.void,
          consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
        }),
      ),
    ),
  );
  const layer = makeScheduledTaskServiceLayer({
    decorateLaunch: (real) => ({
      ...real,
      launch: (launch) =>
        Effect.sync(() => {
          launched.push(launch.modelSelection);
          return makeStubLaunchResult(ThreadId.make("thread:run"), launch);
        }),
    }),
  }).pipe(Layer.provide(layerAccounts));
  return yield* Effect.gen(function* () {
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const { task } = yield* tasks.upsert({ ...TASK, ...input.task });
    yield* tasks.runNow({ id: task.id });
    const [listed] = (yield* tasks.list()).tasks;
    return { launched, refreshes, listed };
  }).pipe(Effect.provide(layer));
});

it.effect("starts on the account with the most room once the limits say its own is used up", () =>
  Effect.gen(function* () {
    const others = [
      account("low", 90),
      account("half", 50),
      account("old", 0, ["gpt-5"]),
      // Turned off for the task's project.
      account("off", 0),
    ];
    const run = yield* runOnce({
      cached: [account("codex", 40), ...others],
      fresh: [account("codex", 100), ...others],
      task: { useAnotherAccount: true },
    });
    assert.deepStrictEqual(run.launched, [{ ...TASK.modelSelection, instanceId: id("half") }]);
    assert.strictEqual(run.listed?.useAnotherAccount, true);
    assert.strictEqual(run.listed?.lastRunAccount, id("half"));
    // The task keeps its own account for the next run.
    assert.deepStrictEqual(run.listed?.modelSelection, TASK.modelSelection);
  }),
);

it.effect.each([
  { why: "its own can go on", providers: [account("codex", 99), account("other", 0)] },
  { why: "no other has room", providers: [account("codex", 100), account("other", 100)] },
])("keeps the task's account when $why", ({ providers }) =>
  Effect.gen(function* () {
    const run = yield* runOnce({ cached: providers, task: { useAnotherAccount: true } });
    assert.deepStrictEqual(run.launched, [TASK.modelSelection]);
    assert.isUndefined(run.listed?.lastRunAccount);
  }),
);

it.effect("without the setting, neither switches nor waits for the limits", () =>
  Effect.gen(function* () {
    const run = yield* runOnce({ cached: [account("codex", 100), account("other", 0)] });
    assert.deepStrictEqual(run.launched, [TASK.modelSelection]);
    assert.strictEqual(run.refreshes, 0);
    assert.isUndefined(run.listed?.useAnotherAccount);
  }),
);

it.effect("refuses the choice where it can't be kept, and saves nothing", () =>
  Effect.gen(function* () {
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const sql = yield* SqlClient.SqlClient;
    yield* tasks.upsert({ ...TASK, useAnotherAccount: true }).pipe(Effect.flip);
    assert.deepStrictEqual(yield* sql`SELECT task_id FROM scheduled_tasks`, []);
    yield* tasks.upsert(TASK);
    assert.lengthOf((yield* tasks.list()).tasks, 1);
  }).pipe(Effect.provide(makeScheduledTaskServiceLayer())),
);
