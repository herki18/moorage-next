import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { makeAskedTarget } from "./askedTarget.ts";

const OPUS = "claude-opus-5-6";
const FAR = "2099-01-01T00:00:00.000Z";

function account(
  name: string,
  used: Readonly<Record<string, number>>,
  options: {
    readonly models?: ReadonlyArray<string>;
    readonly resetsAt?: string;
    readonly effortOption?: string;
  } = {},
): ServerProvider {
  const checkedAt = "2026-12-24T10:00:00.000Z";
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: name,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${name}@example.com` },
    checkedAt,
    models: (options.models ?? [OPUS]).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: options.effortOption
        ? {
            optionDescriptors: [
              {
                id: options.effortOption,
                label: "Effort",
                type: "select" as const,
                options: [{ id: "high", label: "High" }],
              },
            ],
          }
        : null,
    })),
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: Object.entries(used).map(([id, usedPercent]) => ({
        id,
        kind: "weekly" as const,
        label: id,
        usedPercent,
        resetsAt: options.resetsAt ?? FAR,
      })),
    },
  };
}

const make = Effect.fnUntraced(function* (
  cached: ReadonlyArray<ServerProvider>,
  fresh: ReadonlyArray<ServerProvider> = cached,
) {
  const providers = yield* Ref.make(cached);
  const pick = makeAskedTarget({
    loadProviders: Ref.get(providers),
    refreshLimits: Ref.set(providers, fresh),
    inFolder: (all) => all,
    canRun: (provider) => Effect.succeed(provider.instanceId !== "signed-out"),
    hasModel: (provider, model) => provider.models.some(({ slug }) => slug === model),
  });
  const ask = (
    helper: string,
    options: { request?: string; named?: string; isReplay?: boolean } = {},
  ) =>
    pick({
      target: {
        providerInstanceId: ProviderInstanceId.make(options.named ?? "any-claudeAgent"),
        model: OPUS,
        options: [{ id: "effort", value: "high" }],
      },
      parent: {
        thread: {
          projectId: ProjectId.make("project"),
          modelSelection: { instanceId: ProviderInstanceId.make("own"), model: OPUS },
        },
      },
      cwd: undefined,
      request: options.request ?? "turn",
      helper,
      isReplay: options.isReplay ?? false,
    });
  return {
    ask,
    pick: (...args: Parameters<typeof ask>) =>
      ask(...args).pipe(Effect.map((target) => String(target?.providerInstanceId))),
  };
});

describe("makeAskedTarget", () => {
  it.effect("spreads helpers that start together, and keeps a repeated call's account", () =>
    Effect.gen(function* () {
      const { pick } = yield* make([
        account("own", { five_hour: 0 }),
        account("a", { five_hour: 40 }),
        account("b", { five_hour: 10 }),
        account("out", { five_hour: 100 }),
        account("signed-out", { five_hour: 0 }),
        account("other-models", { five_hour: 0 }, { models: ["claude-fable-5-2"] }),
      ]);
      const helpers = ["1", "2", "3", "4", "5"];
      const picked = yield* Effect.forEach(helpers, (helper) => pick(helper), {
        concurrency: "unbounded",
      });
      assert.deepEqual(picked, ["b", "a", "b", "a", "b"]);
      assert.deepEqual(yield* Effect.forEach(helpers, (helper) => pick(helper)), picked);
      assert.equal(yield* pick("1", { request: "next turn" }), "b");
    }),
  );

  it.effect("goes by the limits as they are now, and only those of the model that runs", () =>
    Effect.gen(function* () {
      const { pick } = yield* make(
        [account("a", { five_hour: 0 }), account("b", { five_hour: 50 })],
        [account("a", { five_hour: 100 }), account("b", { five_hour: 50, seven_day_fable: 100 })],
      );
      assert.equal(yield* pick("1"), "b");
    }),
  );

  it.effect("starts nothing when every account is used up, and names the one back first", () =>
    Effect.gen(function* () {
      const soon = "2098-01-01T00:00:00.000Z";
      const { pick } = yield* make([
        account("own", { five_hour: 100 }),
        account("a", { five_hour: 100 }, { resetsAt: soon }),
      ]);
      const refused = yield* Effect.flip(pick("1"));
      assert.equal(refused.code, "provider_unavailable");
      assert.include(refused.message, `a is back first, at ${soon}`);
      const none = yield* Effect.flip(pick("1", { named: "any-codex" }));
      assert.include(none.message, "No codex account can run");
      // A repeat of a call that already went through must reach its earlier answer.
      assert.equal(yield* pick("2", { isReplay: true }), "own");
    }),
  );

  it.effect("puts the effort a message names under the model's own option", () =>
    Effect.gen(function* () {
      const { ask } = yield* make([
        account("a", {}, { effortOption: "reasoningEffort" }),
        account("b", {}, { effortOption: "effort" }),
      ]);
      const optionOn = (named: string) =>
        ask(named, { named }).pipe(Effect.map((target) => target?.options));
      assert.deepEqual(yield* optionOn("a"), [{ id: "reasoningEffort", value: "high" }]);
      assert.deepEqual(yield* optionOn("b"), [{ id: "effort", value: "high" }]);
    }),
  );

  it.effect("leaves a named account alone, also when it is used up", () =>
    Effect.gen(function* () {
      const { pick } = yield* make([account("a", { five_hour: 100 }), account("b", {})]);
      assert.equal(yield* pick("1", { named: "a" }), "a");
    }),
  );
});
