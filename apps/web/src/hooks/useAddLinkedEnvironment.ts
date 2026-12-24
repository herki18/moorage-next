import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { LinkedEnvironmentConnection } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useContext } from "react";

import { openLinkedThreads, useCanBrowseLinkedThreads } from "../components/LinkedThreadsDialog";
import { toastManager } from "../components/ui/toast";
import {
  type AddEnvironmentPrefill,
  addEnvironmentPrefillAtom,
  useLinkedEnvironmentPairing,
} from "../state/linkedThreadView";

// Shared by every entry point, so a pairing in flight stays busy wherever the machine is offered.
const addingLinkedEnvironmentsAtom = Atom.make<ReadonlyMap<EnvironmentId, true>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("adding-linked-environments"),
);

type Unreachable = Extract<LinkedEnvironmentConnection, { readonly type: "unreachable" }>;

/** Says why a linked machine could not be added from this device, and what would help. */
export function useUnreachableCopy() {
  const gt = useGT();
  return ({ label, offline }: Pick<Unreachable, "label" | "offline">) =>
    offline
      ? {
          title: gt`${{ label }} is not answering`,
          description: gt`It may be asleep or off. Wake it, then try again.`,
        }
      : {
          title: gt`${{ label }} is not reachable from this device`,
          // Browsers block plain http from an https page, so only an https address can answer.
          description:
            window.location.protocol === "https:"
              ? gt`None of its addresses answer here. This page is open over HTTPS, so the machine needs an HTTPS address too, such as its Tailscale HTTPS name.`
              : gt`None of its addresses answer here. Join a network it is on, such as its Tailscale network, and try again.`,
        };
}

/**
 * Adds a machine `viaEnvironmentId` links to with full access to this device in one step. `add`
 * answers null while that machine is already being added.
 */
export function useAddLinkedEnvironment(
  viaEnvironmentId: EnvironmentId,
  options?: {
    /** The machine needs a pairing code, for a caller that already shows the add dialog. */
    readonly onManual?: (prefill: AddEnvironmentPrefill) => void;
    /** For a caller that keeps the reason in view, in place of the toast. */
    readonly onUnreachable?: (environmentId: EnvironmentId, reason: Unreachable) => void;
    /** Runs before Settings opens for a pairing code. */
    readonly onLeave?: () => void;
  },
) {
  const gt = useGT();
  const unreachableCopy = useUnreachableCopy();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const adding = useAtomValue(addingLinkedEnvironmentsAtom);
  const pairWith = useLinkedEnvironmentPairing(viaEnvironmentId);
  const canBrowse = useCanBrowseLinkedThreads(viaEnvironmentId);
  /** `host` is where the linking environment reaches it, for the dialog when it gave no address. */
  const add = async (target: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly host: string | null;
  }): Promise<LinkedEnvironmentConnection | null> => {
    // Read from the registry, not the render: a double tap lands before the re-render.
    const current = registry.get(addingLinkedEnvironmentsAtom);
    if (current.has(target.environmentId)) return null;
    registry.set(addingLinkedEnvironmentsAtom, new Map(current).set(target.environmentId, true));
    const outcome = await pairWith(target).finally(() => {
      const next = new Map(registry.get(addingLinkedEnvironmentsAtom));
      next.delete(target.environmentId);
      registry.set(addingLinkedEnvironmentsAtom, next);
    });
    switch (outcome.type) {
      case "connected":
        toastManager.add({
          type: "success",
          title: gt`Connected to ${{ label: target.label }}`,
          description: gt`This device is paired with it and can use its threads.`,
        });
        return outcome;
      case "unreachable": {
        if (options?.onUnreachable) {
          options.onUnreachable(target.environmentId, outcome);
          return outcome;
        }
        const id = toastManager.add({
          type: "error",
          ...unreachableCopy(outcome),
          // Only this device lacks a route: the linking environment may still read its threads.
          ...(canBrowse && !outcome.offline
            ? {
                actionProps: {
                  children: gt`Browse threads`,
                  onClick: () => {
                    toastManager.close(id);
                    openLinkedThreads({
                      viaEnvironmentId,
                      environmentId: target.environmentId,
                      label: outcome.label,
                    });
                  },
                },
              }
            : {}),
        });
        return outcome;
      }
      case "manual": {
        const prefill = {
          environmentId: target.environmentId,
          label: outcome.label,
          host: outcome.host ?? target.host,
        };
        if (options?.onManual) {
          options.onManual(prefill);
          return outcome;
        }
        setPrefill(prefill);
        options?.onLeave?.();
        void navigate({ to: "/settings/connections" });
        return outcome;
      }
    }
  };
  return { isAdding: (environmentId: EnvironmentId) => adding.has(environmentId), add };
}
