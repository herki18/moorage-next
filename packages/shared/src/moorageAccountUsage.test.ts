import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { accountUsageForInstance } from "./moorageAccountUsage.ts";

const now = Date.parse("2026-12-16T12:00:00.000Z");
const work = ProviderInstanceId.make("claude-work");

function window(
  id: string,
  usedPercent: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return {
    id,
    kind: "weekly",
    label: id,
    usedPercent,
    resetsAt: "2026-12-19T14:00:00.000Z",
    ...extra,
  };
}

function claude(windows: ReadonlyArray<ServerProviderUsageWindow>): ServerProvider {
  return {
    instanceId: work,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "work@example.com" },
    checkedAt: "2026-12-16T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-12-16T11:00:00.000Z", windows },
  };
}

const usage = (windows: ReadonlyArray<ServerProviderUsageWindow>, model: string) =>
  accountUsageForInstance({
    instanceId: work,
    model,
    providers: [claude(windows)],
    sources: [],
    now,
  });

describe("accountUsageForInstance", () => {
  it("keeps a model's own limit only for that model, and names the one that runs out first", () => {
    const windows = [window("seven_day", 27), window("seven_day_fable", 95)];
    expect(usage(windows, "claude-opus-5-5")).toMatchObject({
      windows: [{ id: "seven_day" }],
      tightest: { id: "seven_day" },
      level: "ok",
    });
    expect(usage(windows, "claude-fable-5-2")).toMatchObject({
      windows: [{ id: "seven_day" }, { id: "seven_day_fable" }],
      tightest: { id: "seven_day_fable" },
      level: "low",
    });
  });

  it("calls a used-up account out, but not once its window has reset", () => {
    expect(usage([window("Weekly", 100)], "claude-opus-5-5")?.level).toBe("out");
    expect(
      usage([window("Weekly", 100, { resetsAt: "2026-12-16T11:00:00.000Z" })], "claude-opus-5-5"),
    ).toMatchObject({ tightest: null, level: "ok" });
  });
});
