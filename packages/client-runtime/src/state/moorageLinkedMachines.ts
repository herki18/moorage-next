import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { missingLinkedEnvironments } from "../linkedThread.ts";
import type { createEnvironmentCatalogAtoms } from "./connections.ts";
import type { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";

/** A linked machine this device has not added, with the environment that links to it. */
export interface MissingLinkedMachine {
  readonly viaEnvironmentId: EnvironmentId;
  readonly viaLabel: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The link has full access, so it can hand this app a pairing. */
  readonly canAdd: boolean;
  /** Offered unasked: neither removed on this device nor answered "Not now". */
  readonly offered: boolean;
}

const NONE_MISSING: ReadonlyArray<MissingLinkedMachine> = [];

/** The linked machines a phone has not added, for both phone apps. */
export function createMissingLinkedMachines(input: {
  /** Starts the atoms' names in the developer tools. */
  readonly label: string;
  readonly peerLinks: Pick<
    ReturnType<typeof createPeerLinkEnvironmentAtoms>,
    "list" | "pairClient"
  >;
  readonly catalog: Pick<
    ReturnType<typeof createEnvironmentCatalogAtoms>,
    "catalogValueAtom" | "removedEnvironmentIdsValueAtom"
  >;
  readonly connectedEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  /** Whether the environment offers links and this app's session there may read who has access. */
  readonly canListLinks: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean;
  /** The machines answered "Not now", or null until they are loaded. */
  readonly dismissed: (get: Atom.AtomContext) => ReadonlyArray<EnvironmentId> | null;
}) {
  const listAtom = (environmentId: EnvironmentId) =>
    input.peerLinks.list({ environmentId, input: { storedOnly: true } });

  /**
   * Connected environments whose links this app may list and ask a client pairing over. There is no
   * primary environment on mobile, so every one of them can offer the machines it links to.
   */
  const pairingEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
    const next = get(input.connectedEnvironmentIdsAtom).filter(
      (environmentId) =>
        input.canListLinks(get, environmentId) &&
        get(input.peerLinks.pairClient.permissionAtom(environmentId)),
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel(`${input.label}:pairing-environments`));

  /** Each machine once, however many environments link to it. */
  const machinesAtom = Atom.make((get): ReadonlyArray<MissingLinkedMachine> => {
    const catalog = get(input.catalog.catalogValueAtom);
    const dismissed = input.dismissed(get);
    // Until both load it is unknown what is saved or set aside, so nothing flashes in.
    if (dismissed === null || !catalog.isReady) return NONE_MISSING;
    const removed = get(input.catalog.removedEnvironmentIdsValueAtom);
    const machines = new Map<EnvironmentId, MissingLinkedMachine>();
    for (const viaEnvironmentId of get(pairingEnvironmentIdsAtom)) {
      const links = AsyncResult.getOrElse(get(listAtom(viaEnvironmentId)), () => null)?.links ?? [];
      const viaLabel = catalog.entries.get(viaEnvironmentId)?.target.label ?? "";
      for (const { link, canAdd, offered } of missingLinkedEnvironments({
        viaEnvironmentId,
        links,
        saved: catalog.entries,
        removed,
        dismissed: new Set(dismissed),
      })) {
        // The first environment that can add it wins over one that can only read it.
        if (canAdd ? machines.get(link.environmentId)?.canAdd : machines.has(link.environmentId)) {
          continue;
        }
        machines.set(link.environmentId, {
          viaEnvironmentId,
          viaLabel,
          environmentId: link.environmentId,
          label: link.label,
          canAdd,
          offered,
        });
      }
    }
    const next = [...machines.values()];
    const previous = Option.getOrNull(get.self<ReadonlyArray<MissingLinkedMachine>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (machine, index) =>
          machine.environmentId === previous[index]?.environmentId &&
          machine.viaEnvironmentId === previous[index]?.viaEnvironmentId &&
          machine.label === previous[index]?.label &&
          machine.viaLabel === previous[index]?.viaLabel &&
          machine.canAdd === previous[index]?.canAdd &&
          machine.offered === previous[index]?.offered,
      )
      ? previous
      : next;
  }).pipe(Atom.withLabel(`${input.label}:missing-machines`));

  return {
    /**
     * Read from the saved links, without asking the machines; an older server asks every one. So they
     * are read when a reader mounts and when the app comes back (`refresh`), never on a timer.
     */
    machinesAtom,
    /** Links change on the servers, which push nothing, so coming back to the app asks again. */
    refresh: (registry: AtomRegistry.AtomRegistry) => {
      for (const environmentId of registry.get(pairingEnvironmentIdsAtom)) {
        const atom = listAtom(environmentId);
        if (!registry.get(atom).waiting) registry.refresh(atom);
      }
    },
  };
}
