import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentName,
  linkedEnvironmentNames,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { linkedEnvironmentsToOffer } from "@t3tools/client-runtime/linked-thread";
import { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { AppState } from "react-native";
import { useContext, useEffect, useEffectEvent, useMemo } from "react";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import {
  connectedEnvironmentIdsAtom,
  environmentIdentitiesAtom,
  environmentPresentations,
} from "./presentation";
import { mobilePreferencesAtom } from "./preferences";
import { relayEnvironmentDiscovery } from "./relay";
import { environmentSession, sessionHasScope } from "./session";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(
      get(environmentPresentations.presentationAtom(environmentId))?.serverConfig,
    ),
  ).pipe(Atom.withLabel(`mobile-peer-links:offered:${environmentId}`)),
);

const OFFERS_NO_LINKS_ATOM = Atom.make(false).pipe(
  Atom.withLabel("mobile-peer-links:offered:none"),
);
type EnvironmentIdentities = ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
}>;
const EMPTY_IDENTITIES_ATOM = Atom.make<EnvironmentIdentities>([]).pipe(
  Atom.withLabel("mobile-peer-links:identities:empty"),
);
const EMPTY_CONNECTED_IDS_ATOM = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(
  Atom.withLabel("mobile-peer-links:connected:empty"),
);
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine this app is not connected to and the names lack makes them reread.
 * Given `wanted`, only those machines carry this app's own names; the rest keep the link's.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
): ReadonlyMap<EnvironmentId, string> {
  const offered = useAtomValue(
    environmentId === null ? OFFERS_NO_LINKS_ATOM : offersLinkedEnvironmentsAtom(environmentId),
  );
  const queried = offered ? environmentId : null;
  const links = useEnvironmentQuery(
    queried === null ? null : peerLinkEnvironment.names({ environmentId: queried, input: {} }),
  );
  const wantedOthers =
    queried === null ? [] : [...new Set(wanted)].filter((id) => id !== queried).sort();
  // Select only the disconnected subset of `wanted` as a primitive so unrelated host churn does not re-render callers.
  const missingKey = useAtomValue(
    wantedOthers.length > 0 ? connectedEnvironmentIdsAtom : EMPTY_CONNECTED_IDS_ATOM,
    (connectedIds) =>
      wantedOthers.length === 0
        ? ""
        : wantedOthers.filter((id) => !connectedIds.includes(id)).join("\0"),
  );
  const refreshKey = queried === null || missingKey === "" ? "" : `${queried}\0${missingKey}`;
  const registry = useContext(RegistryContext);
  const refreshLacking = useEffectEvent(() => {
    if (queried === null || wantedOthers.length === 0) return;
    const connectedIds = registry.get(connectedEnvironmentIdsAtom);
    const missing = wantedOthers.filter((id) => !connectedIds.includes(id));
    if (missing.length > 0) peerLinkEnvironment.refreshNamesLacking(registry, queried, missing);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links made outside this app are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (refreshKey !== "") refreshLacking();
  }, [refreshKey]);
  const linkRows = offered ? links.data?.links : undefined;
  // Select only the named machines' local names, as a primitive, so other catalog changes do not re-render callers.
  const localNames = useAtomValue(
    linkRows && linkRows.length > 0 ? environmentIdentitiesAtom : EMPTY_IDENTITIES_ATOM,
    (identities) =>
      JSON.stringify(
        identities.filter(
          (identity) =>
            (wanted.length === 0 || wanted.includes(identity.environmentId)) &&
            linkRows?.some((link) => link.environmentId === identity.environmentId),
        ),
      ),
  );
  return useMemo(
    () =>
      linkRows && linkRows.length > 0
        ? linkedEnvironmentNames({
            links: linkRows,
            environments: JSON.parse(localNames) as EnvironmentIdentities,
          })
        : EMPTY_LINKED_ENVIRONMENTS,
    [linkRows, localNames],
  );
}

/**
 * Reads, when called, the name `environmentId` links `target` by, or `undefined`. Keeps the
 * names loaded without re-rendering on any machine's local name, for press handlers.
 */
export function useLinkedEnvironmentNameReader(environmentId: EnvironmentId | null) {
  const offered = useAtomValue(
    environmentId === null ? OFFERS_NO_LINKS_ATOM : offersLinkedEnvironmentsAtom(environmentId),
  );
  const links = useEnvironmentQuery(
    offered && environmentId !== null
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const registry = useContext(RegistryContext);
  const linkRows = offered ? links.data?.links : undefined;
  return (target: EnvironmentId): string | undefined =>
    linkRows === undefined
      ? undefined
      : linkedEnvironmentName({
          links: linkRows,
          environmentId: target,
          localLabel:
            registry
              .get(environmentIdentitiesAtom)
              .find((identity) => identity.environmentId === target)?.label ?? null,
        });
}

/**
 * The user's other machines, for picking one to link `environmentId` to,
 * including those only on their T3 Connect account. Reads that environment's
 * links only while `enabled`, since listing them asks every linked machine
 * whether it answers.
 */
export function useLinkableMachines(environmentId: EnvironmentId, enabled: boolean) {
  const { environments } = useEnvironments();
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  // Connect hosts are listed only once something asked for them, so ask on open.
  const discoverIfUnasked = useEffectEvent(() => {
    if (discovery.environments.size === 0 && !discovery.refreshing) void refreshDiscovery();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discovery follows the picker's visibility, which a card's mount or a dialog's open sets
  useEffect(() => {
    if (enabled) discoverIfUnasked();
  }, [enabled]);
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    connect: discovery.environments,
  });
}

/**
 * Connected environments whose links this app may list and ask a client pairing over. There is no
 * primary environment on mobile, so every one of them can offer the machines it links to.
 */
const pairingEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const next = get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(offersLinkedEnvironmentsAtom(environmentId)) &&
      get(peerLinkEnvironment.pairClient.permissionAtom(environmentId)) &&
      sessionHasScope(get(environmentSession.sessionStateAtom(environmentId)), AuthAccessReadScope),
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every((id, index) => id === previous[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("mobile-peer-links:pairing-environments"));

/** A full-access linked machine this device has not added, with the environment that links to it. */
export interface LinkedEnvironmentOffer {
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

const NO_OFFERS: ReadonlyArray<LinkedEnvironmentOffer> = [];

/**
 * The machines to offer unasked, each once however many environments link to it. Those removed
 * on this device or answered "Not now" are left out; Settings still adds them on request.
 */
const linkedEnvironmentOffersAtom = Atom.make((get): ReadonlyArray<LinkedEnvironmentOffer> => {
  const preferences = get(mobilePreferencesAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);
  // Until both load it is unknown what is saved or set aside, so nothing flashes in.
  if (!AsyncResult.isSuccess(preferences) || !catalog.isReady) return NO_OFFERS;
  const dismissed = new Set(preferences.value.dismissedLinkedEnvironmentOffers ?? []);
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
}).pipe(Atom.withLabel("mobile-peer-links:offers"));

/**
 * Linked machines to offer this device. Listing links asks every linked machine whether it
 * answers, so they are read when a reader mounts and when the app comes back, never on a timer.
 */
export function useLinkedEnvironmentOffers(): ReadonlyArray<LinkedEnvironmentOffer> {
  const registry = useContext(RegistryContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links change on the servers, which push nothing, so coming back to the app asks again
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      for (const environmentId of registry.get(pairingEnvironmentIdsAtom)) {
        const atom = peerLinkEnvironment.list({ environmentId, input: {} });
        if (!registry.get(atom).waiting) registry.refresh(atom);
      }
    });
    return () => subscription.remove();
  }, [registry]);
  return useAtomValue(linkedEnvironmentOffersAtom);
}
