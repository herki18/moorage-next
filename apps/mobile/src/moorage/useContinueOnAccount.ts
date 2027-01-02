import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
import { continueOffer, continueSource } from "@t3tools/client-runtime/moorage-continue-offer";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { limitsAutoRefreshSetAtom } from "../features/usage/usageLimitsRefresh";
import { useNowMinuteMs } from "../lib/clock";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useThreadStructureValue } from "../state/use-thread-detail";

const NOTHING_ATOM = Atom.make(null);

/**
 * The account a used-up thread can continue on, and the press that does it. `onContinue` is the
 * thread's Resume; null where the thread can't be resumed here.
 */
export function useContinueOnAccount(
  thread: ScopedThreadRef,
  onContinue: ((selection: ModelSelection) => Promise<void>) | null,
) {
  const gt = useGT();
  const pressed = useRef(false);
  const [pending, setPending] = useState(false);
  const now = useNowMinuteMs(onContinue !== null);
  const source = useThreadStructureValue(onContinue === null ? null : thread, continueSource);
  const { environmentId } = thread;
  const config = useAtomValue(
    source === null ? NOTHING_ATOM : serverEnvironment.configValueAtom(environmentId),
  );
  const presentations = useAtomValue(
    source === null ? NOTHING_ATOM : environmentPresentations.presentationsWithProvidersAtom,
  );
  const connected = presentations?.get(environmentId)?.connection.phase === "connected";
  useAtomMount(
    connected ? limitsAutoRefreshSetAtom(environmentIdsKey([environmentId])) : NOTHING_ATOM,
  );
  if (onContinue === null || source === null || config === null || presentations === null) {
    return null;
  }
  const offer = continueOffer({
    source,
    config,
    usage: accountUsageReader({ presentations, environmentId, now }),
  });
  if (offer === null) return null;
  const { account, share, keepsSession, selection } = offer;
  return {
    label: gt`Continue on ${{ account }}`,
    line: keepsSession
      ? gt`${{ share }} left. The whole conversation goes along.`
      : gt`${{ share }} left. A summary of the conversation goes along.`,
    pending,
    onPress: async () => {
      // A second press can come before the button shows as disabled.
      if (pressed.current) return;
      pressed.current = true;
      setPending(true);
      await onContinue(selection);
      pressed.current = false;
      setPending(false);
    },
  };
}
