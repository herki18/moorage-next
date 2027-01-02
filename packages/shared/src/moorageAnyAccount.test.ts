import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import type { AccountUsage } from "./moorageAccountUsage.ts";
import { usageLevel } from "./moorageAccountUsage.ts";
import {
  type AccountChoice,
  anyAccountDriver,
  anyAccountId,
  pickAnyAccount,
} from "./moorageAnyAccount.ts";

const id = (name: string) => ProviderInstanceId.make(name);
const claude = ProviderDriverKind.make("claudeAgent");

function account(name: string, usedPercent: number, resetsAt?: string): AccountChoice {
  const tightest = {
    id: "five_hour",
    kind: "session" as const,
    label: "Session",
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
  };
  return {
    instanceId: id(name),
    usage: { tightest, level: usageLevel(tightest) } as AccountUsage,
  };
}

/** Where each of several helpers goes when they are asked for one after the other. */
function spread(choices: ReadonlyArray<AccountChoice>, count: number) {
  const given = new Map<ProviderInstanceId, number>();
  return Array.from({ length: count }, () => {
    const { instanceId } = pickAnyAccount({ choices, own: id("own"), given });
    if (instanceId !== null) given.set(instanceId, (given.get(instanceId) ?? 0) + 1);
    return instanceId;
  });
}

describe("anyAccountDriver", () => {
  const providers = [{ instanceId: id("work"), driver: claude }];

  it("reads back the provider it was made for", () => {
    expect(anyAccountDriver(anyAccountId(claude), providers)).toBe(claude);
  });

  it("is null for a real account, an unknown provider and an account that took the name", () => {
    expect(anyAccountDriver("work", providers)).toBeNull();
    expect(anyAccountDriver("any-codex", providers)).toBeNull();
    const taken = { instanceId: anyAccountId(claude), driver: claude };
    expect(anyAccountDriver(taken.instanceId, [...providers, taken])).toBeNull();
  });
});

describe("pickAnyAccount", () => {
  it("spreads evenly over the accounts with room, the emptiest first, never the own one", () => {
    const choices = [account("own", 5), account("a", 60), account("b", 30), account("low", 90)];
    expect(spread(choices, 5)).toEqual(["b", "a", "b", "a", "b"]);
  });

  it("takes the own account once no other has room, and a nearly used-up one after that", () => {
    expect(spread([account("own", 5), account("low", 90), account("out", 100)], 2)).toEqual([
      "own",
      "own",
    ]);
    expect(spread([account("own", 95), account("low", 90), account("out", 100)], 1)).toEqual([
      "low",
    ]);
  });

  it("counts an account that reports no limits as having room", () => {
    expect(spread([account("low", 90), { instanceId: id("unknown"), usage: null }], 1)).toEqual([
      "unknown",
    ]);
  });

  it("picks none when all are used up, and says which is back first", () => {
    const later = account("later", 100, "2026-12-24T20:00:00.000Z");
    const sooner = account("sooner", 100, "2026-12-24T14:20:00.000Z");
    expect(pickAnyAccount({ choices: [later, sooner], own: id("own"), given: new Map() })).toEqual({
      instanceId: null,
      backFirst: sooner,
    });
    expect(
      pickAnyAccount({ choices: [account("a", 100)], own: id("own"), given: new Map() }),
    ).toEqual({ instanceId: null, backFirst: null });
  });
});
