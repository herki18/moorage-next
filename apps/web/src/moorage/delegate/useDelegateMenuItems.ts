import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type Delegation,
  delegateQuery,
  matchDelegateTargets,
} from "@t3tools/client-runtime/moorage-delegation";
import {
  DELEGATE_DESCRIPTION,
  delegateChoiceNote,
  delegationAccount,
  delegationTitle,
} from "@t3tools/client-runtime/moorage-delegation-text";
import { type M, useMessages } from "gt-react";

import type { ModelEsque } from "../../components/chat/providerIconUtils";
import type { ComposerTrigger } from "../../composer-logic";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  delegateUsageAtom,
  NO_USAGE_ATOM,
  type WebDelegateTarget,
  webDelegateTargets,
} from "./delegateTargets";
import { useRecentDelegations } from "./recentDelegations";

export interface DelegateMenuItem {
  readonly id: string;
  readonly type: "delegate";
  readonly delegation: Delegation;
  readonly target: WebDelegateTarget;
  /** When its limits were read. */
  readonly now: number;
  readonly label: string;
  readonly description: string;
  /** The part of the description after the account. */
  readonly note: string;
}

/** T3 Code's own commands with `/delegate` second, after `/model`. */
export const withDelegateCommand = <Command>([first, ...rest]: ReadonlyArray<Command>, m: M) => [
  ...(first === undefined ? [] : [first]),
  {
    id: "slash:delegate",
    type: "slash-command" as const,
    command: "delegate" as const,
    label: "/delegate",
    description: m(DELEGATE_DESCRIPTION),
  },
  ...rest,
];

const MAX_ITEMS = 60;

/** Who can do the work, for what was typed after `/delegate`. Null while another menu is open. */
export function useDelegateMenuItems(input: {
  readonly trigger: ComposerTrigger | null;
  readonly environmentId: EnvironmentId;
  readonly own: ProviderInstanceId;
  readonly models: {
    readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
    readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  };
}): DelegateMenuItem[] | null {
  const m = useMessages();
  const { trigger, environmentId, own, models } = input;
  const query = trigger?.kind === "slash-command" ? delegateQuery(trigger.query) : null;
  const usage = useAtomValue(query === null ? NO_USAGE_ATOM : delegateUsageAtom(environmentId));
  const recent = useRecentDelegations(environmentId);
  if (query === null) return null;
  const targets = webDelegateTargets({ ...models, own, usage });
  return matchDelegateTargets({ query, targets, recent })
    .slice(0, MAX_ITEMS)
    .map(({ delegation, target, usedBefore }) => {
      const note = delegateChoiceNote({ target, usedBefore }, m);
      return {
        id: `delegate:${target.instanceId}:${target.model}`,
        type: "delegate",
        delegation,
        target,
        now: usage.now,
        label: delegationTitle(delegation, target),
        description: [delegationAccount(target, m), note].filter(Boolean).join(" · "),
        note,
      };
    });
}
