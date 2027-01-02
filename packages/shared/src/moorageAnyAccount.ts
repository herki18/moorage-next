import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { copySorted } from "./Array.ts";
import type { AccountUsage } from "./moorageAccountUsage.ts";
import { remainingPercent } from "./usageLimits.ts";

const ANY_ACCOUNT_PREFIX = "any-";

/**
 * Stands in for an instance id where the app picks the account, as in
 * `model:any-claudeAgent/claude-opus-5-6`. It is an id so that an agent only has to copy it.
 */
export const anyAccountId = (driver: ProviderDriverKind): ProviderInstanceId =>
  ProviderInstanceId.make(`${ANY_ACCOUNT_PREFIX}${driver}`);

/**
 * What follows "any-", for a computer that cannot check it against the accounts: a real instance
 * may be called that too.
 */
export const anyAccountOf = (instanceId: string): string | null =>
  instanceId.startsWith(ANY_ACCOUNT_PREFIX) ? instanceId.slice(ANY_ACCOUNT_PREFIX.length) : null;

/** The provider an "any account" id names. Null for a real instance, whatever its id starts with. */
export function anyAccountDriver(
  instanceId: string,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
): ProviderDriverKind | null {
  const driver = anyAccountOf(instanceId);
  if (driver === null) return null;
  if (providers.some((provider) => provider.instanceId === instanceId)) return null;
  return providers.find((provider) => provider.driver === driver)?.driver ?? null;
}

export interface AccountChoice {
  readonly instanceId: ProviderInstanceId;
  /** For the model that will run. Null when the account reports no limits, so nothing rules it out. */
  readonly usage: AccountUsage | null;
}

const levelOf = ({ usage }: AccountChoice) => usage?.level ?? "ok";

/** Whether the account has room, rather than being nearly or fully used up. */
export const accountHasRoom = (choice: AccountChoice) => levelOf(choice) === "ok";

const roomLeft = ({ usage }: AccountChoice) =>
  usage?.tightest ? remainingPercent(usage.tightest) : 100;

export type AnyAccountPick =
  | { readonly instanceId: ProviderInstanceId }
  /** Every account is used up; `backFirst` is the one that can go on soonest, when that is known. */
  | { readonly instanceId: null; readonly backFirst: AccountChoice | null };

/**
 * The account the next helper runs on. The thread's own account waits until no other has room, and
 * a nearly used-up one until none has. Helpers are spread evenly over the accounts that qualify.
 */
export function pickAnyAccount(input: {
  readonly choices: ReadonlyArray<AccountChoice>;
  readonly own: ProviderInstanceId;
  /** How many helpers this request already gave each account. */
  readonly given: ReadonlyMap<ProviderInstanceId, number>;
}): AnyAccountPick {
  const { choices, own, given } = input;
  const at = (level: "ok" | "low", isOwn: boolean) =>
    choices.filter((choice) => levelOf(choice) === level && (choice.instanceId === own) === isOwn);
  const qualifying = [at("ok", false), at("ok", true), at("low", false), at("low", true)].find(
    (group) => group.length > 0,
  );
  if (qualifying === undefined) {
    const backAt = (choice: AccountChoice) => {
      const time = Date.parse(choice.usage?.tightest?.resetsAt ?? "");
      return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
    };
    const [backFirst] = copySorted(choices, (left, right) => backAt(left) - backAt(right));
    return {
      instanceId: null,
      backFirst: backFirst && Number.isFinite(backAt(backFirst)) ? backFirst : null,
    };
  }
  const count = ({ instanceId }: AccountChoice) => given.get(instanceId) ?? 0;
  const [next] = copySorted(
    qualifying,
    (left, right) => count(left) - count(right) || roomLeft(right) - roomLeft(left),
  );
  return { instanceId: next!.instanceId };
}
