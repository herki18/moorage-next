import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { copySorted } from "@t3tools/shared/Array";
import type { AccountUsage } from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent } from "@t3tools/shared/usageLimits";

/** Another account of the same provider that can take over a thread whose account is used up. */
export interface ContinueOnAccount {
  readonly provider: ServerProvider;
  /** For the thread's model. */
  readonly usage: AccountUsage;
  /** Whether it reads the same session files; if not, it starts from a summary of the thread. */
  readonly keepsSession: boolean;
}

const roomLeft = ({ usage }: ContinueOnAccount) =>
  usage.tightest ? remainingPercent(usage.tightest) : 100;

/**
 * The account to offer: one with room before one that is low, then one that keeps the session,
 * then the one with the most left. Null when none is known to have anything left.
 */
export function continueOnAccount(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly current: ProviderInstanceId;
  readonly model: string;
  /** `accountUsageReader`'s. */
  readonly usage: (instanceId: ProviderInstanceId, model: string | null) => AccountUsage | null;
}): ContinueOnAccount | null {
  const { providers, current, model } = input;
  const own = providers.find((provider) => provider.instanceId === current);
  if (!own) return null;
  const session = own.continuation?.groupKey;
  const candidates = providers.flatMap((provider): ReadonlyArray<ContinueOnAccount> => {
    if (
      provider.driver !== own.driver ||
      provider.instanceId === current ||
      !provider.enabled ||
      provider.status !== "ready" ||
      provider.auth.status === "unauthenticated" ||
      !provider.models.some(({ slug }) => slug === model)
    ) {
      return [];
    }
    const usage = input.usage(provider.instanceId, model);
    if (usage === null || usage.level === "out") return [];
    const keepsSession = session !== undefined && provider.continuation?.groupKey === session;
    return [{ provider, usage, keepsSession }];
  });
  const [best] = copySorted(
    candidates,
    (left, right) =>
      Number(left.usage.level === "low") - Number(right.usage.level === "low") ||
      Number(right.keepsSession) - Number(left.keepsSession) ||
      roomLeft(right) - roomLeft(left),
  );
  return best ?? null;
}
