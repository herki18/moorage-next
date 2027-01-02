import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useAtomValue } from "@effect/atom-react";
import { continueOnAccount } from "@t3tools/client-runtime/moorage-continue-on";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { createModelSelection, normalizeSelectionOptions } from "@t3tools/shared/model";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { InlineButton } from "../../components/ui/button";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

interface ContinueOnAccountProps {
  readonly environmentId: EnvironmentId;
  /** The run the limit stopped; key the row by it. */
  readonly run: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly modelSelection: ModelSelection;
  };
  readonly threadSelection: ModelSelection;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  /** Resume's own path, on the given account. */
  readonly onContinue: (selection: ModelSelection) => Promise<void>;
}

/** A row in the limit notice that offers another account with room, or nothing. */
export function ContinueOnAccount({
  environmentId,
  run,
  threadSelection,
  entries,
  onContinue,
}: ContinueOnAccountProps) {
  const gt = useGT();
  const [continuing, setContinuing] = useState(false);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const stopped = run.providerInstanceId;
  const driver = entries.find((entry) => entry.instanceId === stopped)?.driverKind;
  const hasOthers = entries.some(
    (entry) => entry.driverKind === driver && entry.instanceId !== stopped && entry.enabled,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server once, when the row appears, for limits an idle account has not reported
  useEffect(() => {
    if (!hasOthers) return;
    void refreshUsageLimits(
      environmentId,
      () => refreshProviders({ environmentId, input: { limitsOnly: true, fresh: false } }),
      true,
    );
  }, [environmentId, hasOthers, refreshProviders]);

  const from = threadSelection.instanceId === stopped ? threadSelection : run.modelSelection;
  const offer = continueOnAccount({
    // A project can turn an account off for itself.
    providers: entries.map((entry) => ({
      ...entry.snapshot,
      enabled: entry.enabled && entry.isAvailable,
    })),
    current: stopped,
    model: from.model,
    usage: accountUsageReader({ presentations, environmentId, now }),
  });
  if (offer === null) return null;

  const { provider, usage, keepsSession } = offer;
  const account = resolveProviderInstanceDisplayName(provider);
  const share = `${usage.tightest ? remainingPercent(usage.tightest) : 100}%`;
  const press = async () => {
    setContinuing(true);
    await onContinue(
      normalizeSelectionOptions(
        createModelSelection(provider.instanceId, from.model, from.options),
        provider.driver,
        provider.models.find(({ slug }) => slug === from.model)?.capabilities,
        from,
      ),
    );
    setContinuing(false);
  };
  return (
    <ComposerBanner.Row layout="wrap-actions">
      <ComposerBanner.Icon />
      <ComposerBanner.Content className="text-muted-foreground">
        {keepsSession
          ? gt`${{ share }} left. The whole conversation goes along.`
          : gt`${{ share }} left. A summary of the conversation goes along.`}
      </ComposerBanner.Content>
      <ComposerBanner.Actions className="min-w-0 px-1">
        <InlineButton touchTarget="padded" disabled={continuing} onClick={() => void press()}>
          {gt`Continue on ${{ account }}`}
        </InlineButton>
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}
