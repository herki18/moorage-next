import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useAtomValue } from "@effect/atom-react";
import { continueOffer, type ContinueSource } from "@t3tools/client-runtime/moorage-continue-offer";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { InlineButton } from "../../components/ui/button";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

interface ContinueOnAccountProps {
  readonly environmentId: EnvironmentId;
  /** What the limit stopped; key the row by its run. */
  readonly source: ContinueSource;
  /** Resume's own path, on the given account. */
  readonly onContinue: (selection: ModelSelection) => Promise<void>;
}

/** A row in the limit notice that offers another account with room, or nothing. */
export function ContinueOnAccount({ environmentId, source, onContinue }: ContinueOnAccountProps) {
  const gt = useGT();
  const [continuing, setContinuing] = useState(false);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = config?.providers ?? [];
  const driver = providers.find(({ instanceId }) => instanceId === source.instanceId)?.driver;
  const hasOthers = providers.some(
    (provider) =>
      provider.driver === driver && provider.instanceId !== source.instanceId && provider.enabled,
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

  const offer =
    config &&
    continueOffer({
      source,
      config,
      usage: accountUsageReader({ presentations, environmentId, now }),
    });
  if (!offer) return null;

  const { account, share, keepsSession, selection } = offer;
  const press = async () => {
    setContinuing(true);
    await onContinue(selection);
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
