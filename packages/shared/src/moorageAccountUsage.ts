import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

import { collectProviderUsageLimits, remainingPercent } from "./usageLimits.ts";

/** Below this share left, an account warns before it runs out. */
const LOW_USAGE_REMAINING_PERCENT = 10;

export type AccountUsageLevel = "ok" | "low" | "out";

export interface AccountUsage {
  readonly account: UsageLimitsReport["accounts"][number];
  /** The windows that limit the model: the account-wide ones and those for that model. */
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  /** The window with the least left, which runs out first. */
  readonly tightest: ServerProviderUsageWindow | null;
  readonly level: AccountUsageLevel;
}

// Claude names a model's own weekly allowance `seven_day_<model>` instead of listing model ids;
// the server's `windowLimitsModel` reads it the same way.
const CLAUDE_SCOPED_WINDOW_PREFIX = "seven_day_";
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

function usageWindowAppliesToModel(
  driver: ServerProvider["driver"],
  window: ServerProviderUsageWindow,
  model: string | null,
): boolean {
  if (driver === "claudeAgent" && window.id.startsWith(CLAUDE_SCOPED_WINDOW_PREFIX)) {
    const scope = window.id.slice(CLAUDE_SCOPED_WINDOW_PREFIX.length);
    return model !== null && scopeToken(model).includes(scope);
  }
  if (model === null) return window.modelIds === undefined && window.providerIds === undefined;
  return (
    (window.modelIds === undefined || window.modelIds.includes(model)) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? ""))
  );
}

function hasReset(window: ServerProviderUsageWindow, now: number): boolean {
  if (window.resetsAt === undefined) return false;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) && at <= now;
}

export function usageLevel(window: ServerProviderUsageWindow | null): AccountUsageLevel {
  if (window === null) return "ok";
  const left = remainingPercent(window);
  if (left <= 0) return "out";
  return left < LOW_USAGE_REMAINING_PERCENT ? "low" : "ok";
}

/**
 * The limits of the account an instance spends, as the Usage page reports them, narrowed to what
 * limits one model, or with a null model to the limits every model shares. Null when the provider
 * reports no limits.
 */
export function accountUsageForInstance(input: {
  readonly instanceId: ProviderInstanceId;
  readonly model: string | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): AccountUsage | null {
  const report = collectProviderUsageLimits(
    input.instanceId,
    input.providers,
    input.sources,
    input.now,
    input.model,
  );
  const account =
    report?.accounts.find((candidate) => candidate.instanceId === input.instanceId) ??
    (report?.accounts.length === 1 ? report.accounts[0] : undefined);
  if (!account || account.limits.unavailable || account.limits.windows.length === 0) return null;
  return accountUsageForModel(account, input.model, input.now);
}

/** One account's limits narrowed to one model, without collecting the account again. */
export function accountUsageForModel(
  account: AccountUsage["account"],
  model: string | null,
  now: number,
): AccountUsage {
  const windows = account.limits.windows.filter((window) =>
    usageWindowAppliesToModel(account.driver, window, model),
  );
  let tightest: ServerProviderUsageWindow | null = null;
  for (const window of windows) {
    if (hasReset(window, now)) continue;
    if (tightest === null || window.usedPercent > tightest.usedPercent) tightest = window;
  }
  return { account, windows, tightest, level: usageLevel(tightest) };
}
