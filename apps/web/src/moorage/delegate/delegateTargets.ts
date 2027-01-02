import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type DelegateAccountTarget,
  delegateAccountTargets,
} from "@t3tools/client-runtime/moorage-delegation";
import { delegateModelLabel } from "@t3tools/client-runtime/moorage-delegation-text";
import { accountUsageForModel, accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import * as Atom from "effect/reactivity/Atom";

import { type ModelEsque } from "../../components/chat/providerIconUtils";
import { providerClients } from "../../components/settings/providerDriverMeta";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { environmentPresentations } from "../../state/presentation";

/** A target with what draws its provider's logo. */
export interface WebDelegateTarget extends DelegateAccountTarget {
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
}

interface Usage {
  readonly read: ReturnType<typeof accountUsageReader> | null;
  readonly now: number;
}

export const NO_USAGE_ATOM = Atom.make((): Usage => ({ read: null, now: 0 }));

/** Each account's limits, as of when the list or card that shows them opened. */
export const delegateUsageAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): Usage => {
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const now = Date.now();
    return { read: accountUsageReader({ presentations, environmentId, now }), now };
  }).pipe(Atom.withLabel("moorage-delegate-usage")),
);

export function webDelegateTargets(input: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly own: ProviderInstanceId | null;
  /** The provider to list first, instead of the thread's own. */
  readonly first?: ProviderDriverKind | undefined;
  readonly usage: Usage;
}): ReadonlyArray<WebDelegateTarget> {
  const { read, now } = input.usage;
  const ready = input.instanceEntries.filter(isProviderInstancePickerReady);
  const first = input.first ?? ready.find((entry) => entry.instanceId === input.own)?.driverKind;
  // Work goes to the thread's own provider most often.
  const entries = ready.toSorted(
    (left, right) => Number(right.driverKind === first) - Number(left.driverKind === first),
  );
  const byInstance = new Map(entries.map((entry) => [entry.instanceId, entry]));
  const byDriver = new Map(entries.map((entry) => [entry.driverKind, entry]));
  return delegateAccountTargets(
    entries.map((entry) => {
      const account = read?.(entry.instanceId, null) ?? null;
      return {
        instanceId: entry.instanceId,
        driverKind: entry.driverKind,
        name: entry.displayName,
        providerName: providerClients.get(entry.driverKind)?.label ?? entry.displayName,
        models: (input.modelOptionsByInstance.get(entry.instanceId) ?? [])
          .filter((option) => !option.isLegacy && !option.isUnavailable)
          .map((option) => ({
            slug: option.slug,
            shortName: option.shortName,
            subProvider: option.subProvider,
            name: option.name,
            label: delegateModelLabel(option, entry.driverKind),
            capabilities: entry.models.find(({ slug }) => slug === option.slug)?.capabilities,
          })),
        usageFor: (model) => account && accountUsageForModel(account, model, now),
      };
    }),
    input.own,
  ).map((target) => {
    const entry = byInstance.get(target.instanceId) ?? byDriver.get(target.driverKind);
    return {
      ...target,
      acpRegistryAgentId: entry?.acpRegistryAgentId,
      acpRegistryIconUrl: entry?.acpRegistryIconUrl,
    };
  });
}
