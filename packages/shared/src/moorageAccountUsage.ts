import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

import {
  accountKeyResolver,
  collectProviderUsageLimits,
  instanceHubs,
  type LimitPresentations,
  limitAccountsByInstance,
  nativeReport,
  planUsageWindows,
  poolMember,
  remainingPercent,
  windowLimitsModel,
} from "./usageLimits.ts";

/** Below this share left, an account warns before it runs out. */
const LOW_USAGE_REMAINING_PERCENT = 20;

export type AccountUsageLevel = "ok" | "low" | "out";

export interface AccountUsage {
  readonly provider: ServerProvider;
  readonly account: UsageLimitsReport["accounts"][number];
  /** Every limit of the account, as the Usage page shows them. */
  readonly limits: ServerProviderUsageLimits;
  /** Those that limit the model, or with no model the ones every model shares. */
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  /** The windows that can stop it, without a cap that only covers spending beyond the plan. */
  readonly deciding: ReadonlyArray<ServerProviderUsageWindow>;
  /**
   * The limit that stops the model first, or when used up the one it waits for. Null when nothing
   * limits it, or when its limits have reset since they were read.
   */
  readonly tightest: ServerProviderUsageWindow | null;
  readonly level: AccountUsageLevel;
}

type Driver = ServerProvider["driver"];
type Windows = ReadonlyArray<ServerProviderUsageWindow>;

const resetTime = (window: ServerProviderUsageWindow) => {
  const at = Date.parse(window.resetsAt ?? "");
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
};

export const hasReset = (window: ServerProviderUsageWindow, now: number) =>
  resetTime(window) <= now;

export function usageLevel(window: ServerProviderUsageWindow | null): AccountUsageLevel {
  if (window === null) return "ok";
  const left = remainingPercent(window);
  // At extra cost the account goes on past this one, so it is low rather than used up.
  if (window.usedPercent >= 100 && window.overageAllowed !== true) return "out";
  return left < LOW_USAGE_REMAINING_PERCENT ? "low" : "ok";
}

function appliesToModel(driver: Driver, window: ServerProviderUsageWindow, model: string | null) {
  if (driver === "claudeAgent" && !windowLimitsModel(window, model)) return false;
  if (model === null) return window.modelIds === undefined && window.providerIds === undefined;
  if (driver === "opencode" && window.id.startsWith("go_") && !model.startsWith("opencode-go/")) {
    return false;
  }
  return (
    (window.modelIds === undefined || window.modelIds.includes(model)) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? ""))
  );
}

/**
 * The allowances a model can draw on, in the order it draws on them; it stops when all are used
 * up. Decides the same as `exhaustedUsageWindow`, which answers only whether it has stopped.
 */
function allowances(provider: ServerProvider, driver: Driver, all: Windows, model: string | null) {
  const windows = planUsageWindows(driver, all).filter((window) =>
    appliesToModel(driver, window, model),
  );
  const only = (...ids: ReadonlyArray<string>) => windows.filter(({ id }) => ids.includes(id));
  switch (driver) {
    case "claudeAgent": {
      // The monthly cap covers extra usage beyond a plan's own windows.
      const plan = all.some(({ id }) => id === "five_hour" || id === "seven_day");
      return [plan ? windows.filter(({ id }) => id !== "monthly_spend") : windows];
    }
    case "cursor": {
      const [auto, api] = [only("autoPercentUsed"), only("apiPercentUsed")];
      if (auto.length === 0 || api.length === 0) return [only("totalPercentUsed")];
      return model === null || /^(auto|default|grok|composer)/.test(model) ? [auto, api] : [api];
    }
    case "antigravity": {
      const poolOf = (id: string) => /^(gemini|3p)-/.exec(id)?.[1];
      const pool = (name: string) => windows.filter(({ id }) => (poolOf(id) ?? name) === name);
      if (model === null) {
        const names = new Set(windows.flatMap(({ id }) => poolOf(id) ?? []));
        return names.size === 0 ? [windows] : [...names].map(pool);
      }
      const slug = provider.models.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const family = /^(gemini|claude|gpt)-/.exec(slug)?.[1];
      return [family === undefined ? windows : pool(family === "gemini" ? "gemini" : "3p")];
    }
    default:
      return [windows];
  }
}

/** How near a window is to stopping the account; a full one that lets it go on comes just below. */
const usedUp = (window: ServerProviderUsageWindow) =>
  usageLevel(window) === "out" ? 101 : Math.min(100, window.usedPercent);

/** The window an allowance stops at first, or once used up the last one it waits for. */
function tightestOf(windows: Windows, now: number): ServerProviderUsageWindow | null {
  let tightest: ServerProviderUsageWindow | null = null;
  for (const window of windows) {
    if (hasReset(window, now)) continue;
    const more = tightest === null ? 1 : usedUp(window) - usedUp(tightest);
    if (more > 0 || (more === 0 && tightest && resetTime(window) > resetTime(tightest))) {
      tightest = window;
    }
  }
  return tightest;
}

function tightestAllowance(pools: ReadonlyArray<Windows>, model: string | null, now: number) {
  const known = pools.filter((pool) => pool.length > 0).map((pool) => tightestOf(pool, now));
  const usable = known.filter((window) => usageLevel(window) !== "out");
  if (usable.length === 0) {
    return known.reduce(
      (first, window) => (first && window && resetTime(window) < resetTime(first) ? window : first),
      known[0] ?? null,
    );
  }
  // A model draws on them in turn; an account is as good as its fullest one.
  return model === null
    ? usable.reduce((best, window) =>
        best && (!window || window.usedPercent < best.usedPercent) ? window : best,
      )
    : usable[0]!;
}

/** Reads each instance's own account, by the same rows and numbers as the Usage page. */
export function accountUsageReader(input: {
  readonly presentations: LimitPresentations;
  readonly environmentId: EnvironmentId;
  readonly now: number;
}) {
  const { presentations, environmentId, now } = input;
  const config = presentations.get(environmentId)?.serverConfig;
  const providers = config?.providers ?? [];
  const sources = config?.usageLimitSources ?? [];
  const rows = limitAccountsByInstance(presentations, environmentId);

  const accountOf = (provider: ServerProvider, model: string | null) => {
    if (instanceHubs(provider, sources).length > 0) {
      // Which of a hub's accounts answers is known only when it has one.
      const report = collectProviderUsageLimits(
        provider.instanceId,
        providers,
        sources,
        now,
        model,
      );
      return report?.accounts.length === 1 ? report.accounts[0] : undefined;
    }
    const row = rows.get(provider.instanceId);
    if (!row) return undefined;
    const plan = row.plan ?? provider.auth.label;
    return {
      id: provider.instanceId,
      driver: provider.driver,
      label: provider.displayName?.trim() || String(provider.driver),
      instanceId: provider.instanceId,
      resetCreditInput:
        row.redeem?.environmentId === environmentId
          ? row.redeem.input
          : { instanceId: provider.instanceId },
      ...(plan ? { plan } : {}),
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: row.limits,
    } satisfies AccountUsage["account"];
  };

  /** Null when the instance's account reports no limits. */
  return (instanceId: ProviderInstanceId, model: string | null): AccountUsage | null => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const account = provider && accountOf(provider, model);
    if (!account || account.limits.unavailable || account.limits.windows.length === 0) return null;
    return narrow(provider, account, model, now);
  };
}

function narrow(
  provider: ServerProvider,
  account: AccountUsage["account"],
  model: string | null,
  now: number,
): AccountUsage {
  const { driver } = account;
  const all = account.limits.windows;
  const pools = allowances(provider, driver, all, model);
  const tightest = tightestAllowance(pools, model, now);
  // A limit of an allowance the model never draws on doesn't concern it.
  const drawn = new Set(pools.flat());
  const pooled = new Set(allowances(provider, driver, all, null).flat());
  const live = all.filter((window) => !hasReset(window, now));
  const asShown = (window: ServerProviderUsageWindow) =>
    poolMember({ driver, limits: { ...account.limits, windows: live } }, window, now).window;
  const deciding = all.filter((window) => drawn.has(window)).map(asShown);
  return {
    provider,
    account,
    limits: { ...account.limits, windows: all.map(asShown) },
    windows: all
      .filter(
        (window) =>
          appliesToModel(driver, window, model) && (drawn.has(window) || !pooled.has(window)),
      )
      .map(asShown),
    deciding,
    tightest,
    level: usageLevel(tightest),
  };
}

/** One account's limits narrowed to one model, without reading the account again. */
export const accountUsageForModel = (usage: AccountUsage, model: string | null, now: number) =>
  narrow(usage.provider, usage.account, model, now);

/**
 * The accounts of a usage report with the one the selection runs on first and marked, each with the
 * numbers the model picker shows. Behind a hub with several accounts nobody knows which one answers,
 * so none is marked; a lone account needs no mark.
 */
export function accountsInUseFirst(
  input: Parameters<typeof accountUsageReader>[0],
  selection: Pick<ModelSelection, "instanceId">,
  accounts: UsageLimitsReport["accounts"],
): ReadonlyArray<{ readonly account: AccountUsage["account"]; readonly inUse: boolean }> {
  const config = input.presentations.get(input.environmentId)?.serverConfig;
  const providers = config?.providers ?? [];
  const sources = config?.usageLimitSources ?? [];
  const read = accountUsageReader(input);
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Two instances can share a login, and the report names it after either one.
  const loginOf = (instanceId: ProviderInstanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return (provider && resolveKey(nativeReport(provider))) ?? instanceId;
  };
  const hubLogins = new Map(
    sources.flatMap((source) =>
      source.accounts.map((account) => [`${source.id}:${account.id}`, resolveKey(account)]),
    ),
  );
  const selected = providers.find((provider) => provider.instanceId === selection.instanceId);
  const marks =
    accounts.length > 1 && selected !== undefined && instanceHubs(selected, sources).length === 0;
  const login = loginOf(selection.instanceId);
  const used = marks
    ? accounts.findIndex(
        ({ id, instanceId }) => (instanceId ? loginOf(instanceId) : hubLogins.get(id)) === login,
      )
    : -1;
  const shown = accounts.map((account, index) => {
    const inUse = index === used;
    const instanceId = inUse ? selection.instanceId : account.instanceId;
    const usage = instanceId ? read(instanceId, null) : null;
    if (!usage) return { account, inUse };
    const { resetCreditInput, limits } = account;
    return {
      account: {
        // Named like the model button names it, not after another instance with the same login.
        ...(inUse ? usage.account : account),
        ...(resetCreditInput ? { resetCreditInput } : {}),
        // The report's credits belong to the redemption it offers.
        limits: { ...usage.limits, resetCredits: limits.resetCredits },
      },
      inUse,
    };
  });
  return [...shown.filter(({ inUse }) => inUse), ...shown.filter(({ inUse }) => !inUse)];
}
