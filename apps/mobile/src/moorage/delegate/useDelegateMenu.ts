import { useAtomValue } from "@effect/atom-react";
import { type Delegation, rememberDelegationOn } from "@t3tools/client-runtime/moorage-delegation";
import { delegateChoices } from "@t3tools/client-runtime/moorage-delegation-text";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { useMessages } from "gt-react-native";
import * as Atom from "effect/reactivity/Atom";

import type { ComposerCommandItem } from "../../features/threads/ComposerCommandPopover";
import type { ModelOption } from "../../lib/modelOptions";
import {
  recentDelegationsAtom,
  saveMobilePreferences,
  usageLimitsShowUsedAtom,
} from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";

export interface DelegateMenu {
  readonly itemsFor: (query: string) => ReadonlyArray<ComposerCommandItem>;
  readonly onChosen: (delegation: Delegation) => void;
}

const CLOSED = Atom.make(null);
/** Each account's limits as of when `/delegate` was typed. */
const usageReaderAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const now = Date.now();
    return { read: accountUsageReader({ presentations, environmentId, now }), now };
  }).pipe(Atom.withLabel("mobile:delegate-usage")),
);

/** Who can do the work, for what is typed after `/delegate`. Reads limits only while it is open. */
export function useDelegateMenu(input: {
  readonly draftMessage: string;
  readonly environmentId: EnvironmentId;
  readonly own: ProviderInstanceId | null;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly modelOptions: ReadonlyArray<ModelOption>;
}): DelegateMenu {
  const m = useMessages();
  const { environmentId, own, providers, modelOptions } = input;
  const isOpen = /\/d(?:elegate)?\s/iu.test(input.draftMessage);
  const usage = useAtomValue(isOpen ? usageReaderAtom(environmentId) : CLOSED);
  const recent = useAtomValue(recentDelegationsAtom);
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const savePreferences = useAtomCommand(saveMobilePreferences);
  return {
    itemsFor: (query) =>
      usage === null
        ? []
        : delegateChoices({
            query,
            providers: providers ?? [],
            options: modelOptions
              .filter((option) => !option.isHidden && !option.isLegacy && !option.isUnavailable)
              .map((option) => ({
                instanceId: option.selection.instanceId,
                model: option.slug,
              })),
            own,
            usage: usage.read,
            now: usage.now,
            showUsed,
            recent: recent[environmentId] ?? [],
            resolve: m,
          }).map((choice) => ({ ...choice, type: "delegate" })),
    onChosen: (delegation) => {
      void savePreferences({
        transform: (current) => ({
          recentDelegations: rememberDelegationOn(
            current.recentDelegations ?? {},
            environmentId,
            delegation,
          ),
        }),
      });
    },
  };
}
