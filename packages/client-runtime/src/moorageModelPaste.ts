import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { anyAccountId } from "@t3tools/shared/moorageAnyAccount";

import { collectModelMentionsOutsideCodeBlocks } from "./composerModelMentions.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

type Account = Pick<
  ServerProvider,
  "instanceId" | "driver" | "displayName" | "enabled" | "auth" | "models"
>;

/** An account a pasted text named that could not be found on its new computer. */
interface MissingAccount {
  /** Null when the id stands for several accounts, and nothing tells which one was meant. */
  readonly name: string | null;
  readonly id: string;
  /** Whether the text now names any account of the same provider, or stayed as it was. */
  readonly replaced: boolean;
}

const offers = ({ models }: Account, model: string) =>
  models.some(({ slug, aliases }) => slug === model || aliases?.includes(model));

/** The same sign-in, or for a provider that tells no address the same name. */
function isSameAccount(left: Account, right: Account) {
  if (left.driver !== right.driver) return false;
  const [one, other] = [left, right].map(({ auth }) => auth.email?.trim().toLowerCase());
  return one && other
    ? one === other
    : resolveProviderInstanceDisplayName(left) === resolveProviderInstanceDisplayName(right);
}

/**
 * A model mention names its account by an id, and each computer gives its own ids. The same id can
 * be nothing on another computer, or another account. This puts in the ids of the computer the text
 * is pasted on.
 */
export function modelMentionsFor(input: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  /** Where the text was copied. Without it only an id that is unknown here is looked up elsewhere. */
  readonly copiedFrom: EnvironmentId | undefined;
  readonly accounts: ReadonlyMap<EnvironmentId, ReadonlyArray<Account>>;
}): { readonly text: string; readonly missing: ReadonlyArray<MissingAccount> } {
  const { accounts, copiedFrom, environmentId, text } = input;
  const here = accounts.get(environmentId);
  const missing: MissingAccount[] = [];
  if (here === undefined || copiedFrom === environmentId) return { text, missing };
  let result = "";
  let cursor = 0;
  for (const { instanceId, model, start } of collectModelMentionsOutsideCodeBlocks(text)) {
    const named = (list: ReadonlyArray<Account>) =>
      list.filter((account) => account.instanceId === instanceId && offers(account, model));
    const origins =
      copiedFrom !== undefined
        ? [accounts.get(copiedFrom) ?? []]
        : named(here).length > 0
          ? []
          : [...accounts].flatMap(([id, list]) => (id === environmentId ? [] : [list]));
    const theirs = origins.flatMap(named);
    const [first] = theirs;
    if (first === undefined) continue;
    const able = here.filter((account) => account.enabled && offers(account, model));
    // Two computers can use one id for two accounts. That only one of them is here proves nothing.
    const isClear = theirs.every((their) => isSameAccount(first, their));
    const match = isClear ? able.find((account) => isSameAccount(first, account)) : undefined;
    const instead =
      match?.instanceId ??
      (able.some(({ driver }) => driver === first.driver) ? anyAccountId(first.driver) : undefined);
    if (match === undefined) {
      const name = isClear ? resolveProviderInstanceDisplayName(first) : null;
      missing.push({ name, id: instanceId, replaced: instead !== undefined });
    }
    if (instead === undefined) continue;
    const at = start + "model:".length;
    result += text.slice(cursor, at) + instead;
    cursor = at + instanceId.length;
  }
  return { text: result + text.slice(cursor), missing };
}
