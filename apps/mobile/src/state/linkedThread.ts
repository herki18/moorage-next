import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  connectLinkedEnvironment,
  type LinkedEnvironmentConnection,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";
import { useRef, useState } from "react";

import { connectPairingUrl, reachesEnvironment } from "../connection/onboarding";
import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { buildPairingUrl } from "../features/connection/pairing";
import { environmentPresentations } from "./presentation";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
).pipe(Atom.withLabel("mobile-linked-thread-reach:empty-presentations"));

/**
 * What places a delegated task's thread: this app's own connections, and the links `environmentId`
 * holds. Links are listed only while a task runs somewhere this app is not connected to.
 */
export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">>,
) {
  // Only subscribe to environment presentations when a remote child exists so host churn elsewhere
  // does not re-render local subagent rows or sheets.
  const hasRemote = subagents.some(
    (subagent) => subagent.childThreadId === null && subagent.remoteChild !== undefined,
  );
  const presentationById = useAtomValue(
    hasRemote ? environmentPresentations.presentationsAtom : NO_PRESENTATIONS_ATOM,
  );
  const ownConnection = (id: EnvironmentId) => {
    const own = presentationById.get(id);
    return own && { connected: own.connection.phase === "connected" };
  };
  const remote = hasRemote
    ? subagents.flatMap((subagent) =>
        subagent.childThreadId === null &&
        subagent.remoteChild !== undefined &&
        ownConnection(subagent.remoteChild.environmentId)?.connected !== true
          ? [subagent.remoteChild.environmentId]
          : [],
      )
    : [];
  const links = useLinkedEnvironments(remote.length > 0 ? environmentId : null, remote);
  return { ownConnection, isLinked: (id: EnvironmentId) => links.has(id) };
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" }
  | { readonly phase: "connecting"; readonly environmentId: EnvironmentId }
  | {
      readonly phase: "unreachable";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly offline: boolean;
    };

/** A machine `viaEnvironmentId` links to, which this app can add through that link. */
export interface LinkedEnvironmentToAdd {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * Adds a linked machine to this app. One step when the linking environment can get a pairing for
 * this app; otherwise the caller opens the add-environment screen, which reads what was learned
 * about the machine. One machine at a time: `add` answers null while another is under way.
 */
export function useAddLinkedEnvironment() {
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  // A session without the pairing permission fails here, before asking, and pairs by hand.
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairingUrl, quiet);
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const busy = useRef(false);
  const add = async (
    machine: LinkedEnvironmentToAdd,
  ): Promise<LinkedEnvironmentConnection | null> => {
    if (busy.current) return null;
    busy.current = true;
    setState({ phase: "connecting", environmentId: machine.environmentId });
    const outcome = await connectLinkedEnvironment({
      label: machine.label,
      requestPairing: async () => {
        const result = await requestPairing({
          environmentId: machine.viaEnvironmentId,
          input: { environmentId: machine.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: machine.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          pairingUrl: buildPairingUrl(host, pairingCode),
          expectedEnvironmentId: machine.environmentId,
        });
        return result._tag === "Success";
      },
    }).finally(() => {
      busy.current = false;
    });
    setState(
      outcome.type === "unreachable"
        ? {
            phase: "unreachable",
            environmentId: machine.environmentId,
            label: outcome.label,
            offline: outcome.offline,
          }
        : { phase: "idle" },
    );
    if (outcome.type === "manual") {
      setPrefill({
        environmentId: machine.environmentId,
        label: outcome.label,
        host: outcome.host,
      });
    }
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
 * The thread of `target`, streamed through the environment that links to it. The stream runs only
 * while `active`; what it last showed stays, so coming back to the screen shows it at once.
 */
export function useLinkedThreadView(target: LinkedThreadTarget, active: boolean) {
  const viewTarget = {
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  };
  const live = useEnvironmentQuery(active ? peerLinkEnvironment.threadView(viewTarget) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  return {
    view,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}
