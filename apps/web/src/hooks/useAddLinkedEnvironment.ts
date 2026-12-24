import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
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

/**
 * Adds a machine `viaEnvironmentId` links to with full access to this device in one step, and
 * tells the user how it went. A machine that needs a pairing code opens the add-environment
 * dialog for it, through `onManual` when the caller already shows that dialog.
 */
export function useAddLinkedEnvironment(
  viaEnvironmentId: EnvironmentId,
  options?: { readonly onManual?: (prefill: AddEnvironmentPrefill) => void },
) {
  const gt = useGT();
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
  }) => {
    // Read from the registry, not the render: a double tap lands before the re-render.
    const current = registry.get(addingLinkedEnvironmentsAtom);
    if (current.has(target.environmentId)) return;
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
        return;
      case "unreachable": {
        const id = toastManager.add({
          type: "error",
          title: gt`${{ label: outcome.label }} is not reachable from this device`,
          // Browsers block plain http from an https page, so only an https address can answer.
          description:
            window.location.protocol === "https:"
              ? gt`None of its addresses answer here. This page is open over HTTPS, so the machine needs an HTTPS address too, such as its Tailscale HTTPS name.`
              : gt`None of its addresses answer here. Join a network it is on, such as its Tailscale network, and try again.`,
          // Only this device lacks a route: the linking environment may still read its threads.
          ...(canBrowse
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
        return;
      }
      case "manual": {
        const prefill = {
          environmentId: target.environmentId,
          label: outcome.label,
          host: outcome.host ?? target.host,
        };
        if (options?.onManual) {
          options.onManual(prefill);
          return;
        }
        setPrefill(prefill);
        void navigate({ to: "/settings/connections" });
      }
    }
  };
  return { isAdding: (environmentId: EnvironmentId) => adding.has(environmentId), add };
}
