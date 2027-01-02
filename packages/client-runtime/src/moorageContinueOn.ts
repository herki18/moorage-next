import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { copySorted } from "@t3tools/shared/Array";
import type { AccountUsage } from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent } from "@t3tools/shared/usageLimits";

import { canContinueConversation } from "./handoff.ts";
import { isProviderSnapshotPickerReady } from "./state/providerInstanceDisplay.ts";

/** Another account of the same provider that can take over a thread whose account is used up. */
export interface ContinueOnAccount {
  readonly provider: ServerProvider;
  /** For the thread's model. */
  readonly usage: AccountUsage;
  /** Whether it reads the same session files; if not, it starts from a summary of the thread. */
  readonly keepsSession: boolean;
}

const roomLeft = (usage: AccountUsage) => (usage.tightest ? remainingPercent(usage.tightest) : 100);

/** Two instances can hold one login, whose limits are then the same reading. */
const sameLogin = (left: AccountUsage | null, right: AccountUsage) =>
  left?.account.email !== undefined &&
  left.account.email === right.account.email &&
  left.limits.checkedAt === right.limits.checkedAt;

/**
 * The account to offer: one with room before one that is low, then one that keeps the session,
 * then the one with the most left. Null when none is known to have anything left.
 */
export function continueOnAccount(input: {
  /** With `enabled` as the thread's project sets it. */
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The account the stopped run used, which the thread's own pick may have left since. */
  readonly current: ProviderInstanceId;
  readonly model: string;
  /** `accountUsageReader`'s. */
  readonly usage: (instanceId: ProviderInstanceId, model: string | null) => AccountUsage | null;
}): ContinueOnAccount | null {
  const { providers, current, model } = input;
  const own = providers.find((provider) => provider.instanceId === current);
  if (!own) return null;
  const ownUsage = input.usage(current, model);
  const candidates = providers.flatMap((provider): ReadonlyArray<ContinueOnAccount> => {
    if (
      provider.driver !== own.driver ||
      provider.instanceId === current ||
      !provider.enabled ||
      !isProviderSnapshotPickerReady(provider) ||
      provider.auth.status === "unauthenticated" ||
      !provider.models.some(({ slug, aliases }) => slug === model || aliases?.includes(model))
    ) {
      return [];
    }
    const keepsSession = canContinueConversation(current, provider.instanceId, providers);
    // Antigravity history stays with its Google profile.
    if (own.driver === "antigravity" && !keepsSession) return [];
    const usage = input.usage(provider.instanceId, model);
    if (usage === null || roomLeft(usage) === 0 || sameLogin(ownUsage, usage)) return [];
    return [{ provider, usage, keepsSession }];
  });
  const [best] = copySorted(
    candidates,
    (left, right) =>
      Number(left.usage.level === "low") - Number(right.usage.level === "low") ||
      Number(right.keepsSession) - Number(left.keepsSession) ||
      roomLeft(right.usage) - roomLeft(left.usage),
  );
  return best ?? null;
}
