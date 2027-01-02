import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useAtomValue } from "@effect/atom-react";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { limitName } from "@t3tools/shared/moorageAccountUsageCopy";
import { T, useGT, useMessages } from "gt-react";
import { type ComponentPropsWithRef, type ReactElement, useState } from "react";

import { AccountSummary } from "../../components/chat/ComposerUsageLimits";
import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Kbd } from "../../components/ui/kbd";
import {
  PreviewCard,
  PreviewCardPopup,
  PreviewCardTrigger,
} from "../../components/ui/preview-card";
import { CLOSE_GRACE_MS, OPEN_DELAY_MS } from "../../components/ui/shared-tooltip";
import { LimitWindows } from "../../components/usage/UsageLimits";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { environmentPresentations } from "../../state/presentation";
import { useCardLimits, useModelButtonAccountLabel, usePickerNow } from "./PickerAccountUsage";

interface ModelButtonCardProps {
  readonly environmentId: EnvironmentId | null;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly entry: ProviderInstanceEntry | null;
  readonly modelLabel: string;
  readonly detail: string | null | undefined;
  readonly shortcutLabel: string | null;
}

export type ModelButtonCardInfo = ModelButtonCardProps;

/**
 * Renders the composer's model button and, on hover or focus, a card naming the account that
 * answers. The props the picker's trigger passes land on the button itself.
 */
function ModelButtonCardTrigger({
  card,
  suppressed,
  render,
  ...buttonProps
}: ComponentPropsWithRef<"button"> & {
  readonly card: ModelButtonCardInfo;
  /** True while the picker is open, which already shows all of this. */
  readonly suppressed: boolean;
  readonly render: ReactElement;
}) {
  const account = useModelButtonAccountLabel(card.environmentId, card.entry, card.model);
  const [open, setOpen] = useState(false);
  const shown = open && !suppressed;
  return (
    <PreviewCard open={shown} onOpenChange={setOpen}>
      <PreviewCardTrigger
        // Typed for its default <a>; the props and ref land on the rendered button.
        {...(buttonProps as ComponentPropsWithRef<"a">)}
        render={render}
        // Not in the name, which stays the model that voice control and tests ask for.
        aria-description={account ?? undefined}
        // A tooltip's timing, though the card is too rich for the shared tooltip.
        delay={OPEN_DELAY_MS}
        closeDelay={CLOSE_GRACE_MS}
      />
      {shown ? (
        <PreviewCardPopup
          side="top"
          align="end"
          className="w-[26rem] max-w-[calc(100vw-2rem)]"
          data-model-button-card
        >
          <ModelButtonCardBody {...card} />
        </PreviewCardPopup>
      ) : null}
    </PreviewCard>
  );
}

function ModelButtonCardBody(props: ModelButtonCardProps) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const machine = environmentId
    ? presentations.get(environmentId)?.serverConfig?.environment.label
    : undefined;
  const now = usePickerNow();
  const usage = environmentId
    ? accountUsageReader({ presentations, environmentId, now })(props.instanceId, props.model)
    : null;
  const limits = useCardLimits(usage, now);
  const title = props.detail ? `${props.modelLabel} · ${props.detail}` : props.modelLabel;
  const firstOut =
    usage?.tightest && usage.windows.length > 1 ? limitName(usage.tightest, m) : null;

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex min-w-0 gap-2.5">
        {props.entry ? (
          <ProviderInstanceIcon
            driverKind={props.entry.driverKind}
            displayName={props.entry.displayName}
            accentColor={props.entry.accentColor}
            acpRegistryAgentId={props.entry.acpRegistryAgentId}
            acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
            className="mt-0.5 shrink-0"
            iconClassName="size-5"
          />
        ) : null}
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium">{title}</span>
          <span className="truncate text-xs text-muted-foreground">
            {usage ? (
              <AccountSummary account={usage.account} />
            ) : (
              (props.entry?.displayName ?? null)
            )}
          </span>
          {machine ? (
            <span className="truncate text-xs text-muted-foreground">{gt`On ${{ machine }}`}</span>
          ) : null}
        </div>
      </div>
      {usage && usage.windows.length > 0 ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-border/70 px-2.5 py-2">
          <LimitWindows
            compact
            driver={usage.account.driver}
            accentColor={usage.account.accentColor}
            windows={limits.windows}
            marks={limits.marks}
            now={now}
          />
          {firstOut ? (
            <span
              className={cn(
                "text-xs",
                usage.level === "ok" && "text-muted-foreground",
                usage.level === "low" && "text-warning-foreground",
                usage.level === "out" && "text-destructive-foreground",
              )}
            >
              {usage.level === "out"
                ? gt`${{ limit: firstOut }} is used up`
                : gt`${{ limit: firstOut }} runs out first`}
            </span>
          ) : null}
        </div>
      ) : null}
      {props.shortcutLabel ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2 text-xs text-muted-foreground">
          <T>Change model or account</T>
          <Kbd>{props.shortcutLabel}</Kbd>
        </div>
      ) : null}
    </div>
  );
}

/** The button itself when there is no card to show. */
export function withModelButtonCard(
  card: ModelButtonCardInfo | null,
  suppressed: boolean,
  button: ReactElement,
): ReactElement {
  return card ? (
    <ModelButtonCardTrigger card={card} suppressed={suppressed} render={button} />
  ) : (
    button
  );
}
