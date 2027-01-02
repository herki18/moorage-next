import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { expect, it } from "vite-plus/test";

import { continueOnAccount } from "./moorageContinueOn.ts";

const now = Date.parse("2026-12-16T12:00:00.000Z");
const here = EnvironmentId.make("here");

interface Account {
  readonly driver?: string;
  readonly used?: number;
  readonly session?: string;
  readonly login?: string;
  readonly models?: ReadonlyArray<string>;
  readonly change?: Partial<ServerProvider>;
}

function account(name: string, input: Account): ServerProvider {
  const checkedAt = "2026-12-16T11:00:00.000Z";
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make(input.driver ?? "codex"),
    displayName: name,
    continuation: { groupKey: input.session ?? name },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${input.login ?? name}@example.com` },
    checkedAt,
    models: (input.models ?? ["model"]).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(input.used === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: input.used,
                resetsAt: "2026-12-19T14:00:00.000Z",
              },
            ],
          },
        }),
    ...input.change,
  };
}

function offer(accounts: Readonly<Record<string, Account>>) {
  const providers = Object.entries(accounts).map(([name, input]) => account(name, input));
  const best = continueOnAccount({
    providers,
    current: ProviderInstanceId.make("stopped"),
    model: "model",
    usage: accountUsageReader({
      presentations: new Map([
        [here, { entry: { target: { label: "here" } }, serverConfig: { providers } }],
      ]),
      environmentId: here,
      now,
    }),
  });
  return best && [best.provider.instanceId, best.keepsSession ? "session" : "summary"];
}

const stopped = { used: 100, session: "shared" };

it.each<[string, Readonly<Record<string, Account>>, ReturnType<typeof offer>]>([
  ["the most room", { stopped, a: { used: 60 }, b: { used: 30 } }, ["b", "summary"]],
  [
    "a shared session before more room",
    { stopped, a: { used: 60, session: "shared" }, b: { used: 30 } },
    ["a", "session"],
  ],
  [
    "room before a shared session that is low",
    { stopped, a: { used: 90, session: "shared" }, b: { used: 30 } },
    ["b", "summary"],
  ],
  ["nothing when the others are used up", { stopped, a: { used: 100 }, b: { used: 99.8 } }, null],
  ["nothing when the others report no limits", { stopped, a: {} }, null],
  [
    "only accounts that can take the work",
    {
      stopped,
      off: { used: 0, change: { enabled: false } },
      broken: { used: 0, change: { status: "error" } },
      signedOut: { used: 0, change: { auth: { status: "unauthenticated" } } },
      without: { used: 0, models: ["other"] },
      other: { used: 0, driver: "claudeAgent" },
      able: { used: 50 },
    },
    ["able", "summary"],
  ],
  [
    "nothing for the same login again",
    { stopped: { used: 40, login: "one" }, again: { used: 40, login: "one" } },
    null,
  ],
  [
    "nothing for another Google profile",
    { stopped: { ...stopped, driver: "antigravity" }, a: { used: 0, driver: "antigravity" } },
    null,
  ],
])("offers %s", (_name, accounts, expected) => {
  expect(offer(accounts)).toEqual(expected);
});
