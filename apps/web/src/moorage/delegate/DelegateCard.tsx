import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type Delegation,
  MAX_DELEGATES,
  usualEffort,
} from "@t3tools/client-runtime/moorage-delegation";
import { delegationAccount } from "@t3tools/client-runtime/moorage-delegation-text";
import { anyAccountDriver } from "@t3tools/shared/moorageAnyAccount";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useId } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Button } from "../../components/ui/button";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../components/ui/number-field";
import { PopoverClose } from "../../components/ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../../components/ui/select";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { AccountName } from "./AccountName";
import { DelegateRoom } from "./DelegateRoom";
import { delegateUsageAtom, type WebDelegateTarget, webDelegateTargets } from "./delegateTargets";
import { useRecentDelegations } from "./recentDelegations";

const keyOf = ({ instanceId, model }: Pick<Delegation, "instanceId" | "model">) =>
  `${instanceId}\u0000${model}`;

/** Changes a delegation where it stands in the message being written. */
export function DelegateCard(props: {
  readonly environmentId: EnvironmentId;
  readonly delegation: Delegation;
  readonly onChange: (next: Delegation | null) => void;
}) {
  const gt = useGT();
  const { environmentId, delegation } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const settings = useEnvironmentSettings(environmentId);
  const usage = useAtomValue(delegateUsageAtom(environmentId));
  const recent = useRecentDelegations(environmentId);
  const providers = config?.providers ?? [];
  const provider =
    anyAccountDriver(delegation.instanceId, providers) ??
    providers.find(({ instanceId }) => instanceId === delegation.instanceId)?.driver;
  const targets = webDelegateTargets({
    instanceEntries: applyProviderInstanceSettings(
      deriveProviderInstanceEntries(providers),
      settings,
      null,
    ),
    modelOptionsByInstance: getCustomModelOptionsByInstance(settings, providers),
    own: null,
    first: provider,
    usage,
  }).toSorted(
    (left, right) => Number(right.driverKind === provider) - Number(left.driverKind === provider),
  );
  const current = targets.find((target) => keyOf(target) === keyOf(delegation));
  const efforts = current?.efforts ?? [];
  return (
    <div className="flex flex-col gap-3 p-1 text-sm">
      <Field label={<T>How many</T>}>
        {(labelId) => (
          <div className="w-28">
            <NumberField
              size="sm"
              min={1}
              max={MAX_DELEGATES}
              value={delegation.count}
              onValueChange={(count) => {
                if (count !== null) props.onChange({ ...delegation, count });
              }}
            >
              <NumberFieldGroup>
                <NumberFieldDecrement aria-label={gt`One less`} />
                <NumberFieldInput aria-labelledby={labelId} />
                <NumberFieldIncrement aria-label={gt`One more`} />
              </NumberFieldGroup>
            </NumberField>
          </div>
        )}
      </Field>
      {efforts.length > 0 ? (
        <Field label={<T>Effort</T>}>
          {(labelId) => (
            <ToggleGroup
              variant="default"
              size="xs"
              className="w-full flex-wrap"
              aria-labelledby={labelId}
              value={delegation.effort === null ? [] : [delegation.effort]}
              onValueChange={([effort]) => {
                // Pressing the chosen effort again would leave none.
                if (effort !== undefined) props.onChange({ ...delegation, effort: String(effort) });
              }}
            >
              {efforts.map(({ id, label }) => (
                <Toggle key={id} value={id}>
                  {label}
                </Toggle>
              ))}
            </ToggleGroup>
          )}
        </Field>
      ) : null}
      <Field label={<T>Model and account</T>}>
        {(labelId) => (
          <Select
            value={current ? keyOf(current) : null}
            onValueChange={(key) => {
              const target = targets.find((candidate) => keyOf(candidate) === key);
              if (!target) return;
              const keepsEffort = target.efforts.some(({ id }) => id === delegation.effort);
              props.onChange({
                count: delegation.count,
                instanceId: target.instanceId,
                model: target.model,
                effort: keepsEffort ? delegation.effort : usualEffort(target, recent),
              });
            }}
          >
            <SelectTrigger size="sm" aria-labelledby={labelId}>
              {current ? (
                <TargetRow target={current} now={usage.now} />
              ) : (
                <T>Not available any more</T>
              )}
            </SelectTrigger>
            <SelectPopup
              alignItemWithTrigger={false}
              // A phone's keyboard can leave less room than the list's usual height.
              className="max-h-[min(18rem,var(--available-height))] max-w-[calc(100vw-1rem)]"
            >
              {targets.map((target) => (
                <SelectItem key={keyOf(target)} value={keyOf(target)}>
                  <TargetRow target={target} now={usage.now} />
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </Field>
      <div className="flex justify-end border-t border-border/70 pt-2">
        <PopoverClose
          render={<Button variant="ghost-destructive" size="xs" />}
          onClick={() => props.onChange(null)}
        >
          <T context="verb, takes subagents out of the message">Remove</T>
        </PopoverClose>
      </div>
    </div>
  );
}

function Field(props: {
  readonly label: ReactNode;
  readonly children: (labelId: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <span id={id} className="text-xs text-muted-foreground">
        {props.label}
      </span>
      {props.children(id)}
    </div>
  );
}

function TargetRow({ target, now }: { readonly target: WebDelegateTarget; readonly now: number }) {
  const m = useMessages();
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <ProviderInstanceIcon
        driverKind={target.driverKind}
        displayName={target.providerName}
        acpRegistryAgentId={target.acpRegistryAgentId}
        acpRegistryIconUrl={target.acpRegistryIconUrl}
        className="shrink-0"
        iconClassName="size-4"
      />
      <span className="shrink-0">{target.modelLabel}</span>
      {target.accountName === null ? (
        <span className="min-w-0 flex-auto truncate text-muted-foreground">
          {delegationAccount(target, m)}
        </span>
      ) : (
        <AccountName name={target.accountName} className="flex-auto text-muted-foreground" />
      )}
      <DelegateRoom target={target} now={now} />
    </span>
  );
}
