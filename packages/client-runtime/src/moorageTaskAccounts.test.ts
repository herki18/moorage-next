import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { taskAccountNotes } from "./moorageTaskAccounts.ts";

const HERE = EnvironmentId.make("here");
const NOW = Date.parse("2027-01-01T12:00:00Z");
const BACK = "2027-01-02T12:00:00.000Z";

const account = (instanceId: string, usedPercent: number) => ({
  instanceId,
  driver: "codex",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [{ slug: "gpt-6", name: "gpt-6", isCustom: false, capabilities: null }],
  usageLimits: {
    checkedAt: "2027-01-01T11:59:00.000Z",
    windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent, resetsAt: BACK }],
  },
});

const usedUpUntil = (
  task: Partial<ScheduledTask>,
  used: { own?: number; other?: number; thread?: string } = {},
) =>
  taskAccountNotes({
    presentations: new Map([
      [
        HERE,
        {
          entry: { target: { label: "" } },
          serverConfig: {
            providers: [account("codex", used.own ?? 100), account("other", used.other ?? 10)],
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: { other: { driver: "codex", enabled: true } },
            },
          } as unknown as ServerConfig,
        },
      ],
    ]),
    environmentId: HERE,
    task: {
      enabled: true,
      threadId: null,
      threadMode: "new_thread",
      nextRunAt: "2027-01-02T02:00:00.000Z",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
      ...task,
    } as ScheduledTask,
    threadSelection: used.thread
      ? { instanceId: ProviderInstanceId.make(used.thread), model: "gpt-6" }
      : null,
    now: NOW,
  }).usedUpUntil;

it("warns only when the account that will run is back after the next run", () => {
  expect(usedUpUntil({})).toBe(BACK);
  expect(usedUpUntil({ nextRunAt: "2027-01-02T13:00:00.000Z" })).toBeNull();
  expect(usedUpUntil({ enabled: false })).toBeNull();
  expect(usedUpUntil({}, { own: 99 })).toBeNull();
  // Another account takes it, unless that one is used up too.
  expect(usedUpUntil({ useAnotherAccount: true })).toBeNull();
  expect(usedUpUntil({ useAnotherAccount: true }, { other: 100 })).toBe(BACK);
  // A task in a thread runs on that thread's account.
  const bound = { threadId: "thread", threadMode: "continue" } as Partial<ScheduledTask>;
  expect(usedUpUntil(bound, { thread: "codex" })).toBe(BACK);
  expect(usedUpUntil(bound, { thread: "other" })).toBeNull();
});
