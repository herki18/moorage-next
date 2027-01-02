import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { decodeRecentDelegations, formatDelegation } from "./moorageDelegation.ts";
import type { DelegationHelper, DelegationResult } from "./moorageDelegationRuns.ts";
import {
  delegateChoices,
  delegationChipLabel,
  delegationChips,
  delegationLines,
  delegationNames,
  handsWorkOver,
  usedUpNotice,
} from "./moorageDelegationText.ts";

const OPUS = "claude-opus-5-6";
const now = Date.parse("2026-12-24T10:00:00.000Z");
const here = EnvironmentId.make("here");

function account(name: string, usedPercent: number, driver = "claudeAgent"): ServerProvider {
  const checkedAt = "2026-12-24T09:59:00.000Z";
  const effort = driver === "codex" ? "reasoningEffort" : "effort";
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make(driver),
    displayName: name,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${name}@example.com` },
    checkedAt,
    models: [
      {
        ...(driver === "codex"
          ? { slug: "gpt-6.2-sol", name: "GPT-6.2-Sol" }
          : { slug: OPUS, name: "Claude Opus 5.6" }),
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: effort,
              label: "Effort",
              type: "select",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: "2026-12-24T12:00:00.000Z",
        },
      ],
    },
  };
}

const providers = [
  account("codex", 10, "codex"),
  account("first", 0),
  account("second", 40),
  account("third", 100),
];

const presentationsOf = (accounts: ReadonlyArray<ServerProvider>) =>
  new Map([
    [here, { entry: { target: { label: "here" } }, serverConfig: { providers: accounts } }],
  ]);

const choices = (query: string) =>
  delegateChoices({
    query,
    providers,
    options: providers.map(({ instanceId, models }) => ({ instanceId, model: models[0]!.slug })),
    own: ProviderInstanceId.make("first"),
    usage: accountUsageReader({
      presentations: presentationsOf(providers),
      environmentId: here,
      now,
    }),
    now,
    showUsed: false,
    recent: [],
    resolve: mSource,
  }).map(({ label, account, note, room }) => [label, account, note, room?.text]);

describe("delegateChoices", () => {
  it("offers any account, then each one, with the room it has", () => {
    expect(choices("3 opus extra high")).toEqual([
      ["3 × Opus 5.6 · Extra High", "any Claude account", "", "2 of 3 have room"],
      ["3 × Opus 5.6 · Extra High", "second", "", "Session 60%"],
      ["3 × Opus 5.6 · Extra High", "first", "this thread's account", "Session 100%"],
      ["3 × Opus 5.6 · Extra High", "third", "", "resets in 2h 0m"],
    ]);
  });

  it("keeps a model's full name where its short one would run into the count", () => {
    expect(choices("2 sol")).toEqual([["2 × GPT-6.2-Sol · Medium", "codex", "", "Session 90%"]]);
  });
});

describe("delegationChips", () => {
  it("says everything a phone's chip has no card for, and skips what is gone", () => {
    const written = (instanceId: string, model = OPUS) =>
      formatDelegation({ count: 5, instanceId, model, effort: "xhigh" });
    const chips = delegationChips(providers, [
      written("second"),
      written("any-claudeAgent"),
      written("removed"),
      `model:second/${OPUS}`,
    ]);
    expect(chips.map((chip) => delegationChipLabel(chip, mSource))).toEqual([
      "5 × Opus 5.6 · Extra High · second",
      "5 × Opus 5.6 · Extra High · any Claude account",
    ]);
  });
});

describe("usedUpNotice", () => {
  const notice = (name: string, extra: Partial<Parameters<typeof usedUpNotice>[0]> = {}) =>
    usedUpNotice({
      presentations: presentationsOf(providers),
      environmentId: here,
      selection: { instanceId: ProviderInstanceId.make(name), model: OPUS },
      runtime: null,
      now,
      resolve: mSource,
      ...extra,
    });

  it("is only for a message that holds a delegation", () => {
    const chip = formatDelegation({ count: 5, instanceId: "first", model: OPUS, effort: "xhigh" });
    expect(handsWorkOver(`Ask ${chip} to look`)).toBe(true);
    expect(handsWorkOver(`Ask model:first/${OPUS} to look`)).toBe(false);
    expect(handsWorkOver(`\`\`\`\n${chip}\n\`\`\``)).toBe(false);
  });

  it("says which account is used up and when it is back", () => {
    expect(notice("third")).toEqual({
      title: "third is used up",
      detail: "Back in 2h 0m. Until then this thread's agent may be unable to start subagents.",
    });
  });

  it("stays away with room left, no reading, a passed reset, or the limit's own notice up", () => {
    expect(notice("second")).toBeNull();
    expect(notice("removed")).toBeNull();
    expect(notice("third", { now: Date.parse("2026-12-24T12:00:00.000Z") })).toBeNull();
    const failed = { status: "failed", lastErrorClass: "usage_limit" };
    expect(notice("third", { runtime: { ...failed, providerInstanceId: "third" } })).toBeNull();
    expect(notice("third", { runtime: { ...failed, providerInstanceId: "first" } })).not.toBeNull();
  });
});

describe("delegationLines", () => {
  const delegation = { count: 5, instanceId: "second", model: OPUS, effort: "xhigh" };
  const helper = (extra: Partial<DelegationHelper> = {}): DelegationHelper => ({
    id: "helper",
    childThreadId: null,
    title: "Look at the parser",
    providerInstanceId: "second",
    model: OPUS,
    effort: "xhigh",
    state: "done",
    ...extra,
  });
  const child = ThreadId.make("child");
  const line = (
    result: Partial<DelegationResult>,
    accounts: ReadonlyArray<ServerProvider> = providers,
    usageLimitResetAt: string | null = null,
  ) =>
    delegationLines(
      [{ delegation, at: 0, helpers: [], missing: 0, agentLimit: null, ...result }],
      delegationNames(accounts),
      {
        presentations: presentationsOf(accounts),
        environmentId: here,
        now,
        children: [{ id: child, usageLimitResetAt }],
      },
      mSource,
    )[0];

  it("stays silent until the first subagent starts", () => {
    expect(line({})).toBeUndefined();
  });

  it("counts what works and what is done", () => {
    const helpers = [helper(), helper({ state: "working" }), helper({ state: "working" })];
    expect(line({ helpers })).toMatchObject({
      summary: "Asked for 5 × Opus 5.6 · Extra High · 3 started · 2 working · 1 finished",
      warnings: [],
    });
  });

  it("warns about what differs, with a draft for what can be asked again", () => {
    const found = line({
      missing: 2,
      helpers: [
        helper({ model: "claude-haiku-5-5" }),
        helper({ effort: null }),
        helper({ state: "out-of-limit" }),
      ],
    });
    expect(found?.warnings).toEqual([
      {
        text: "Only 3 of 5 started",
        action: {
          label: "Ask for 2 more",
          draft: `Start the missing ones: 2 × model:second/${OPUS} effort:xhigh `,
        },
      },
      { text: "1 ran on claude-haiku-5-5" },
      { text: "1 ran at Medium" },
      {
        text: "1 stopped at a usage limit",
        action: {
          label: "Run on another account",
          draft: `Do again what stopped at a usage limit: 1 × model:any-claudeAgent/${OPUS} effort:xhigh `,
        },
      },
    ]);
  });

  it("offers another account only when one has room, else says when the account is back", () => {
    const helpers = [helper({ state: "out-of-limit", childThreadId: child })];
    const stopped = (accounts: ReadonlyArray<ServerProvider>, resetAt: string | null) =>
      line({ helpers }, accounts, resetAt)?.warnings;
    const offered = [{ action: { label: "Run on another account" } }];
    const [second, full] = [account("second", 100), account("third", 100)];
    expect(stopped([second, account("first", 0)], null)).toMatchObject(offered);
    // Its reading can be older than the limit the subagent hit.
    expect(stopped([account("second", 40)], "2026-12-24T13:30:00.000Z")).toEqual([
      { text: "1 stopped at a usage limit · back in 3h 30m" },
    ]);
    const back = [{ text: "1 stopped at a usage limit · back in 2h 0m" }];
    expect(stopped([second, full], null)).toEqual(back);
    expect(stopped([second, { ...account("first", 0), enabled: false }], null)).toEqual(back);
    expect(stopped([second, account("codex", 0, "codex")], null)).toEqual(back);
    expect(stopped([account("second", 40), full], null)).toEqual([
      { text: "1 stopped at a usage limit" },
    ]);
  });

  it("says that the main agent hit its own limit, and asks it again only once that has reset", () => {
    const ended = (resetAt: string | null, helpers: DelegationHelper[] = []) =>
      line({ missing: 5 - helpers.length, helpers, agentLimit: { resetAt } })?.warnings;
    const text = "The main agent stopped at its own usage limit";
    expect(ended(null)).toEqual([{ text }]);
    expect(ended("2026-12-24T12:00:00.000Z")).toEqual([{ text: `${text} · back in 2h 0m` }]);
    expect(ended("2026-12-24T12:00:00.000Z", [helper()])).toEqual([
      { text: `Only 1 of 5 started · ${text} · back in 2h 0m` },
    ]);
    expect(ended("2026-12-24T09:00:00.000Z")).toMatchObject([
      { text, action: { label: "Ask for 5 more" } },
    ]);
  });
});

describe("decodeRecentDelegations", () => {
  it("keeps what it can read of a saved value", () => {
    const good = [{ count: 5, instanceId: "second", model: OPUS, effort: null }];
    expect(decodeRecentDelegations({ here: good, there: [{ count: "5" }] })).toEqual({
      here: good,
    });
    expect(decodeRecentDelegations(["nonsense"])).toEqual({});
  });
});
