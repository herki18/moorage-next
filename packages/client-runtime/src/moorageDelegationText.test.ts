import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

const choices = (query: string) =>
  delegateChoices({
    query,
    providers,
    options: providers.map(({ instanceId, models }) => ({ instanceId, model: models[0]!.slug })),
    own: ProviderInstanceId.make("first"),
    usage: accountUsageReader({
      presentations: new Map([
        [here, { entry: { target: { label: "here" } }, serverConfig: { providers } }],
      ]),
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
  const line = (result: Partial<DelegationResult>) =>
    delegationLines(
      [{ delegation, at: 0, helpers: [], missing: 0, ...result }],
      delegationNames(providers),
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
