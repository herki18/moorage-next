import { useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  type LinkableMachine,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  connectLinkedEnvironment,
  type LinkedEnvironmentConnection,
  linkedEnvironmentsToOffer,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import {
  createPeerLinkEnvironmentAtoms,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import { createPeerPairingCodeCommand } from "@t3tools/client-runtime/state/peerPairingCode";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, type AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Result from "effect/Result";
import { useEffect, useRef, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { buildPairingUrl } from "../features/settings/pairing.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { relayEnvironmentDiscovery } from "./cloud.ts";
import {
  connectExpectedPairingUrl,
  environmentCatalog,
  environmentPresentations,
  reachesEnvironment,
} from "./environments.ts";
import { preferencesAtom, preferencesLoadedAtom } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, sessionHasScope } from "./server.ts";
import { connectedEnvironmentIdsAtom, environmentServerConfigsAtom } from "./threadList.ts";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);
export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

const mintPairingCode = createPeerPairingCodeCommand(connectionAtomRuntime);

const NO_LINKS = Atom.make(AsyncResult.initial<{ readonly links: ReadonlyArray<never> }>());
const NO_PERMISSION = Atom.make(false);

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    environmentId === null
      ? NO_PERMISSION
      : threadHandoffEnvironment.start.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}

/** apps/mobile's useLinkableMachines: the user's other machines, Connect-only ones included. */
export function useLinkableMachines(
  environmentId: EnvironmentId,
  enabled = true,
): ReadonlyArray<LinkableMachine> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const links = useAtomValue(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : NO_LINKS,
  );
  if (!enabled) return [];
  return linkableMachines({
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      ...presentation,
      environmentId: id,
    })),
    threadEnvironmentId: environmentId,
    links: AsyncResult.getOrElse(links, () => null)?.links ?? [],
    connect: discovery.environments,
  });
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" }
  | { readonly phase: "connecting"; readonly environmentId: EnvironmentId }
  | {
      readonly phase: "unreachable";
      readonly environmentId: EnvironmentId;
      readonly label: string;
    };

/** A machine `viaEnvironmentId` links to, which this app can add through that link. */
export interface LinkedEnvironmentToAdd {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * apps/mobile's useAddLinkedEnvironment: adds a linked machine to this app in one step when the
 * linking environment can get a pairing for it. One machine at a time: `add` answers null while
 * another is under way.
 */
export function useAddLinkedEnvironment() {
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const busy = useRef(false);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const add = async (
    machine: LinkedEnvironmentToAdd,
  ): Promise<LinkedEnvironmentConnection | null> => {
    if (busy.current) return null;
    busy.current = true;
    setState({ phase: "connecting", environmentId: machine.environmentId });
    const outcome = await connectLinkedEnvironment({
      label: machine.label,
      // A session without the pairing permission fails here, before asking, and pairs by hand.
      requestPairing: async () => {
        const result = await runAtomCommand(
          appAtomRegistry,
          peerLinkEnvironment.pairClient,
          {
            environmentId: machine.viaEnvironmentId,
            input: { environmentId: machine.environmentId },
          },
          quiet,
        );
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          reachesEnvironment,
          { host, environmentId: machine.environmentId },
          quiet,
        );
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          connectExpectedPairingUrl,
          {
            pairingUrl: buildPairingUrl(host, pairingCode),
            expectedEnvironmentId: machine.environmentId,
          },
          quiet,
        );
        return result._tag === "Success";
      },
    }).finally(() => {
      busy.current = false;
    });
    setState(
      outcome.type === "unreachable"
        ? { phase: "unreachable", environmentId: machine.environmentId, label: outcome.label }
        : { phase: "idle" },
    );
    return outcome;
  };
  return { state, add };
}

/** Connects this app to the environment `target` lives in, as `useAddLinkedEnvironment` does. */
export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const { state, add } = useAddLinkedEnvironment();
  return { state, connect: () => add(target) };
}

/**
 * Connected environments whose links this app may list and ask a client pairing over. There is no
 * primary environment on mobile, so every one of them can offer the machines it links to.
 */
const pairingEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const configs = get(environmentServerConfigsAtom);
  const next = get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      offersLinkedEnvironments(configs.get(environmentId)) &&
      get(peerLinkEnvironment.pairClient.permissionAtom(environmentId)) &&
      sessionHasScope(get(environmentSession.sessionStateAtom(environmentId)), AuthAccessReadScope),
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every((id, index) => id === previous[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("nitro-peer-links:pairing-environments"));

/** A full-access linked machine this device has not added, with the environment that links to it. */
export interface LinkedEnvironmentOffer extends LinkedEnvironmentToAdd {
  readonly viaLabel: string;
}

const NO_OFFERS: ReadonlyArray<LinkedEnvironmentOffer> = [];

/**
 * apps/mobile's linkedEnvironmentOffersAtom: the machines to offer unasked, each once however
 * many environments link to it, leaving out those removed here or answered "Not now".
 */
const linkedEnvironmentOffersAtom = Atom.make((get): ReadonlyArray<LinkedEnvironmentOffer> => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  // Until both load it is unknown what is saved or set aside, so nothing flashes in.
  if (!get(preferencesLoadedAtom) || !catalog.isReady) return NO_OFFERS;
  const dismissed = new Set(get(preferencesAtom).dismissedLinkedEnvironmentOffers);
  const removed = get(environmentCatalog.removedEnvironmentIdsValueAtom);
  const offers = new Map<EnvironmentId, LinkedEnvironmentOffer>();
  for (const viaEnvironmentId of get(pairingEnvironmentIdsAtom)) {
    const listed = get(peerLinkEnvironment.list({ environmentId: viaEnvironmentId, input: {} }));
    const links = AsyncResult.getOrElse(listed, () => null)?.links ?? [];
    const viaLabel = catalog.entries.get(viaEnvironmentId)?.target.label ?? "";
    for (const link of linkedEnvironmentsToOffer({
      viaEnvironmentId,
      links,
      saved: catalog.entries,
      removed,
      dismissed,
    })) {
      if (offers.has(link.environmentId)) continue;
      offers.set(link.environmentId, {
        viaEnvironmentId,
        viaLabel,
        environmentId: link.environmentId,
        label: link.label,
      });
    }
  }
  const next = [...offers.values()];
  const previous = Option.getOrNull(get.self<ReadonlyArray<LinkedEnvironmentOffer>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every(
      (offer, index) =>
        offer.environmentId === previous[index]?.environmentId &&
        offer.viaEnvironmentId === previous[index]?.viaEnvironmentId &&
        offer.label === previous[index]?.label &&
        offer.viaLabel === previous[index]?.viaLabel,
    )
    ? previous
    : next;
}).pipe(Atom.withLabel("nitro-peer-links:offers"));

/**
 * Linked machines to offer this device. Listing links asks every linked machine whether it
 * answers, so they are read when a reader mounts and when the app comes back, never on a timer.
 */
export function useLinkedEnvironmentOffers(): ReadonlyArray<LinkedEnvironmentOffer> {
  // Links change on the servers, which push nothing, so coming back to the app asks again.
  useEffect(
    () =>
      onAppStateChange((state) => {
        if (state !== "active") return;
        for (const environmentId of appAtomRegistry.get(pairingEnvironmentIdsAtom)) {
          const atom = peerLinkEnvironment.list({ environmentId, input: {} });
          if (!appAtomRegistry.get(atom).waiting) appAtomRegistry.refresh(atom);
        }
      }),
    [],
  );
  return useAtomValue(linkedEnvironmentOffersAtom);
}

/**
 * A fresh pairing code minted on `environmentId` with this client's session there, for linking
 * with `access`. Fails with `PeerPairingCodeError` when the session may not create one.
 */
export async function mintPairingCodeOn(
  environmentId: EnvironmentId,
  access: AuthMcpClientAccess,
): Promise<Result.Result<string, unknown>> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mintPairingCode,
    { environmentId, input: access },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? Result.succeed(result.value)
    : Result.fail(squashAtomCommandFailure(result));
}
