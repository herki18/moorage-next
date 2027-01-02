import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { AccountUsage } from "@t3tools/shared/moorageAccountUsage";
import { describe, expect, it } from "vite-plus/test";

import { continueOffer } from "./moorageContinueOffer.ts";

const account = (
  name: string,
  { driver = "claudeAgent", group }: { readonly driver?: string; readonly group?: string } = {},
) =>
  ({
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make(driver),
    displayName: name,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "model-1" }],
    ...(group ? { continuation: { groupKey: group } } : {}),
  }) as unknown as ServerProvider;

const offer = (
  providers: ReadonlyArray<ServerProvider>,
  used: Readonly<Record<string, number>>,
  canHandOff = true,
) =>
  continueOffer({
    source: {
      instanceId: providers[0]!.instanceId,
      projectId: ProjectId.make("project"),
      modelSelection: {
        instanceId: providers[0]!.instanceId,
        model: "model-1",
        options: [{ id: "effort", value: "high" }],
      },
      canHandOff,
    },
    config: {
      providers: [...providers],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          providers.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
        ),
      },
    },
    usage: (instanceId) => {
      const usedPercent = used[instanceId];
      if (usedPercent === undefined) return null;
      return {
        account: { email: `${instanceId}@example.com` },
        limits: {},
        tightest: { usedPercent },
        level: usedPercent >= 100 ? "out" : "ok",
      } as unknown as AccountUsage;
    },
  });

describe("continueOffer", () => {
  it("offers the account with room on the thread's own model and options", () => {
    expect(
      offer([account("Spent", { group: "home" }), account("Spare", { group: "home" })], {
        Spent: 100,
        Spare: 38,
      }),
    ).toEqual({
      account: "Spare",
      share: "62%",
      keepsSession: true,
      selection: {
        instanceId: "Spare",
        model: "model-1",
        options: [{ id: "effort", value: "high" }],
      },
    });
    expect(offer([account("Spent"), account("AlsoSpent")], { Spent: 100, AlsoSpent: 100 })).toBe(
      null,
    );
  });

  it("keeps a thread that can't be handed off with its own history", () => {
    const used = { Spent: 100, Spare: 0 };
    const elsewhere = [account("Spent", { group: "home" }), account("Spare", { group: "other" })];
    expect(offer(elsewhere, used)).toMatchObject({ account: "Spare", keepsSession: false });
    expect(offer(elsewhere, used, false)).toBe(null);
    const google = (name: string) => account(name, { driver: "antigravity" });
    expect(offer([google("Spent"), google("Spare")], used, false)).toBe(null);
  });
});
