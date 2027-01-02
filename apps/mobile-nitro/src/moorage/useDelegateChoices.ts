import { useAtomValue } from "@effect/atom-react";
import {
  delegateQuery,
  type Delegation,
  rememberDelegationOn,
} from "@t3tools/client-runtime/moorage-delegation";
import {
  type DelegateChoice,
  delegateChoices,
} from "@t3tools/client-runtime/moorage-delegation-text";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ComposerTrigger } from "@t3tools/shared/composerTrigger";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import * as Atom from "effect/reactivity/Atom";

import type { ModelOption } from "../features/modelPicker/modelOptions.ts";
import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../state/preferences.ts";

const CLOSED = Atom.make(null);
/** Each account's limits as of when the list opened. */
const usageReaderAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const now = Date.now();
    return { read: accountUsageReader({ presentations, environmentId, now }), now };
  }).pipe(Atom.withLabel("nitro:delegate-usage")),
);

/** Who can do the work, for what is typed after `/delegate`; null while another menu is open. */
export function useDelegateChoices(input: {
  readonly trigger: ComposerTrigger;
  readonly environmentId: EnvironmentId;
  readonly own: ProviderInstanceId | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly options: ReadonlyArray<ModelOption>;
}): ReadonlyArray<DelegateChoice> | null {
  const m = useMessages();
  const { trigger, environmentId } = input;
  const query = trigger.kind === "slash-command" ? delegateQuery(trigger.query) : null;
  const usage = useAtomValue(query === null ? CLOSED : usageReaderAtom(environmentId));
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const recent = useAtomValue(preferencesAtom, (preferences) => preferences.recentDelegations);
  if (query === null || usage === null) return null;
  return delegateChoices({
    query,
    providers: input.providers,
    options: input.options.filter((option) => !option.isLegacy).map((option) => option.selection),
    own: input.own,
    usage: usage.read,
    now: usage.now,
    showUsed,
    recent: recent[environmentId] ?? [],
    resolve: m,
  });
}

export function rememberDelegation(environmentId: EnvironmentId, used: Delegation): void {
  void savePreferences({
    recentDelegations: rememberDelegationOn(
      readPreferences().recentDelegations,
      environmentId,
      used,
    ),
  });
}
