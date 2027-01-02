import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { Delegation } from "@t3tools/client-runtime/moorage-delegation";
import {
  delegationAccount,
  delegationTitle,
} from "@t3tools/client-runtime/moorage-delegation-text";
import { plural, T, useGT, useMessages, Var } from "gt-react";

import { ContextChipPopover } from "../../components/contextChipParts";
import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { DelegateCard } from "./DelegateCard";

/** What the chip shows of the model and account, kept up to date by the message that holds it. */
export interface DelegateChipModel {
  readonly shortLabel: string;
  readonly driverKind: ProviderDriverKind;
  readonly providerDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
  readonly efforts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  /** Null for any account of the provider. */
  readonly accountName: string | null;
}

/**
 * Work handed over with `/delegate`, in a message. In the composer, pressing it changes how many,
 * the effort, the model and account; `onChange(null)` takes it out.
 */
export function DelegateChip(props: {
  readonly environmentId: EnvironmentId;
  readonly delegation: Delegation;
  readonly model: DelegateChipModel;
  readonly source: string;
  readonly accent: string | undefined;
  readonly onChange: ((next: Delegation | null) => void) | undefined;
  readonly onReturnFocus: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { delegation, model } = props;
  const { count } = delegation;
  const named = {
    modelLabel: model.shortLabel,
    accountName: model.accountName,
    providerName: model.providerDisplayName,
    efforts: model.efforts,
  };
  const title = delegationTitle(delegation, named);
  const account = delegationAccount(named, m);
  return (
    <ContextChipPopover
      kind="neutral"
      accent={props.accent}
      icon={
        <ProviderInstanceIcon
          driverKind={model.driverKind}
          displayName={model.providerDisplayName}
          acpRegistryAgentId={model.acpRegistryAgentId}
          acpRegistryIconUrl={model.acpRegistryIconUrl}
          className="z-auto"
          iconClassName="size-[1em]"
        />
      }
      label={title}
      detail={account}
      accessibleLabel={gt`Subagents: ${{ title }}, ${{ account }}`}
      copyMarkdown={props.source}
      onReturnFocus={props.onReturnFocus}
    >
      {props.onChange ? (
        <DelegateCard
          environmentId={props.environmentId}
          delegation={delegation}
          onChange={props.onChange}
        />
      ) : (
        <div className="space-y-1 p-2 text-sm">
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground">
            {model.accountName === null ? (
              <T>
                Each subagent runs on a <Var>{model.providerDisplayName}</Var> account with room
              </T>
            ) : (
              gt`${plural({ count }, { one: "The subagent runs", other: "All subagents run" })} on ${{ account }}`
            )}
          </p>
        </div>
      )}
    </ContextChipPopover>
  );
}
