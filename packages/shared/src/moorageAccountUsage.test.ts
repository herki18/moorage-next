import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { accountsInUseFirst, accountUsageReader } from "./moorageAccountUsage.ts";
import { collectProviderUsageLimits, exhaustedUsageWindow } from "./usageLimits.ts";

const now = Date.parse("2026-12-16T12:00:00.000Z");
const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");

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
const session = (usedPercent: number, resetsAt = "2026-12-16T15:00:00.000Z") =>
  window("five_hour", usedPercent, { kind: "session", resetsAt });

interface Login {
  readonly driver?: string;
  readonly email?: string;
  readonly windows?: ReadonlyArray<ServerProviderUsageWindow>;
  readonly checkedAt?: string;
}

function provider(name: string, login: Login): ServerProvider {
  const checkedAt = login.checkedAt ?? "2026-12-16T11:00:00.000Z";
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make(login.driver ?? "claudeAgent"),
    displayName: name,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: login.email
      ? { status: "authenticated", email: login.email }
      : { status: "unauthenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(login.windows ? { usageLimits: { checkedAt, windows: login.windows } } : {}),
  };
}

const machine = (providers: ReadonlyArray<ServerProvider>) => ({
  entry: { target: { label: "machine" } },
  serverConfig: { providers },
});

function reader(
  providers: ReadonlyArray<ServerProvider>,
  elsewhere: ReadonlyArray<ServerProvider> = [],
) {
  const read = accountUsageReader({
    presentations: new Map([
      [here, machine(providers)],
      [there, machine(elsewhere)],
    ]),
    environmentId: here,
    now,
  });
  return (name: string, model: string | null = null) => read(ProviderInstanceId.make(name), model);
}

const only = (windows: ReadonlyArray<ServerProviderUsageWindow>, model: string | null = null) =>
  reader([provider("work", { email: "work@example.com", windows })])("work", model);

describe("accountUsageReader", () => {
  it("never lends an account's limits to another login", () => {
    const read = reader([
      provider("personal", { email: "me@example.com", windows: [window("seven_day", 40)] }),
      provider("work", {}),
    ]);
    expect(read("personal")?.tightest?.usedPercent).toBe(40);
    expect(read("work")).toBeNull();
  });

  it("shows a shared login's newest limits under each instance's own name", () => {
    const shared = "me@example.com";
    const read = reader(
      [
        provider("first", { email: shared, windows: [window("seven_day", 40)] }),
        provider("second", { email: shared, windows: [window("seven_day", 40)] }),
        provider("other", { email: "other@example.com", windows: [window("seven_day", 5)] }),
      ],
      [
        provider("remote", {
          email: shared,
          windows: [window("seven_day", 90)],
          checkedAt: "2026-12-16T11:30:00.000Z",
        }),
      ],
    );
    for (const name of ["first", "second"]) {
      expect(read(name)).toMatchObject({
        account: { displayName: name, instanceId: name },
        tightest: { usedPercent: 90 },
      });
    }
    expect(read("other")?.tightest?.usedPercent).toBe(5);
  });

  it("keeps a model's own limit only for that model, and names the one that runs out first", () => {
    const windows = [window("seven_day", 27), window("seven_day_fable", 81)];
    expect(only(windows, "claude-opus-5-5")).toMatchObject({
      windows: [{ id: "seven_day" }],
      tightest: { id: "seven_day" },
      level: "ok",
    });
    expect(only(windows, "claude-fable-5-2")).toMatchObject({
      windows: [{ id: "seven_day" }, { id: "seven_day_fable" }],
      tightest: { id: "seven_day_fable" },
      level: "low",
    });
  });

  it("waits for the last limit to reset, and shows the session as blocked by a spent week", () => {
    expect(only([session(100), window("seven_day", 100)])?.tightest?.id).toBe("seven_day");
    expect(only([session(20), window("seven_day", 100)])).toMatchObject({
      tightest: { id: "seven_day" },
      limits: { windows: [{ usedPercent: 100 }, { usedPercent: 100 }] },
    });
  });

  it("leaves a spent cap on extra usage out of what decides an account", () => {
    const windows = [window("seven_day", 30), window("monthly_spend", 100, { kind: "monthly" })];
    expect(only(windows)).toMatchObject({ deciding: [{ id: "seven_day" }], level: "ok" });
    expect(only(windows)?.windows).toHaveLength(2);
  });

  it("holds nothing against an account once its limits have reset", () => {
    const past = "2026-12-16T11:00:00.000Z";
    expect(only([window("seven_day", 100, { resetsAt: past })])).toMatchObject({
      tightest: null,
      level: "ok",
    });
    expect(
      only([session(20), window("seven_day", 100, { resetsAt: past })])?.limits.windows[0],
    ).toMatchObject({ usedPercent: 20 });
  });

  it.each([
    [
      "claudeAgent",
      ["five_hour", "seven_day", "seven_day_fable", "monthly_spend"],
      ["claude-opus-5-5", "claude-fable-5-2"],
    ],
    ["claudeAgent", ["monthly_spend"], ["claude-opus-5-5"]],
    ["codex", ["primary", "secondary", "individual"], ["gpt-5.5"]],
    ["codex", ["individual"], ["gpt-5.5"]],
    ["githubCopilot", ["chat", "premium (extra cost)"], ["gpt-5.5"]],
    [
      "cursor",
      ["totalPercentUsed", "autoPercentUsed", "apiPercentUsed"],
      ["composer-2", "claude-opus-5-5"],
    ],
    ["cursor", ["totalPercentUsed"], ["composer-2"]],
    [
      "antigravity",
      ["gemini-weekly", "3p-weekly", "gemini-session"],
      ["gemini-3-pro", "claude-opus-5-5", "other"],
    ],
    ["opencode", ["go_weekly", "zen"], ["opencode-go/glm", "opencode/glm"]],
  ])("calls %s with %j used up exactly when the app stops using it", (driver, ids, models) => {
    for (let spent = 0; spent < 2 ** ids.length; spent += 1) {
      const windows = ids.map((id, index) =>
        window(id, spent & (2 ** index) ? 100 : 30, {
          resetsAt: `2026-12-16T${13 + index}:00:00.000Z`,
          ...(id.includes("extra cost") ? { overageAllowed: true } : {}),
        }),
      );
      const account = provider("work", { driver, email: "work@example.com", windows });
      for (const model of [null, ...models]) {
        const stopped = exhaustedUsageWindow(account, now, model);
        const usage = reader([account])("work", model);
        expect([spent, model, usage?.level === "out"]).toEqual([
          spent,
          model,
          stopped !== undefined,
        ]);
        if (model === null && stopped) expect(usage?.tightest?.resetsAt).toBe(stopped.resetsAt);
      }
    }
  });
});

describe("accountsInUseFirst", () => {
  const shared = "me@example.com";
  const providers = [
    provider("other", { email: "other@example.com", windows: [window("seven_day", 5)] }),
    provider("first", { email: shared, windows: [window("seven_day", 40)] }),
    provider("second", { email: shared, windows: [window("seven_day", 40)] }),
    provider("signed-out", {}),
  ];
  const elsewhere = provider("remote", {
    email: shared,
    windows: [window("seven_day", 90)],
    checkedAt: "2026-12-16T11:30:00.000Z",
  });
  const shown = (name: string) => {
    const instanceId = ProviderInstanceId.make(name);
    return accountsInUseFirst(
      {
        presentations: new Map([
          [here, machine(providers)],
          [there, machine([elsewhere])],
        ]),
        environmentId: here,
        now,
      },
      { instanceId },
      collectProviderUsageLimits(instanceId, providers, [], now)?.accounts ?? [],
    ).map(({ account, inUse }) => [
      account.displayName,
      account.limits.windows[0]?.usedPercent,
      inUse,
    ]);
  };

  it("leads with the selected login, under its own name and with the picker's numbers", () => {
    expect(shown("second")).toEqual([
      ["second", 90, true],
      ["other", 5, false],
    ]);
  });

  it("marks no account when the selected login reports none", () => {
    expect(shown("signed-out")).toEqual([
      ["other", 5, false],
      ["first", 90, false],
    ]);
  });
});
