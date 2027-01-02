import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { msg, type M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/index.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type MainServerMatter, mainServerMatters } from "../moorageMainServer.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** What the connected servers say about the main server, and a person's answer to them. */
export function createMainServerMatters<R, E>(app: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const says = createEnvironmentRpcSubscriptionAtomFamily(app.runtime, {
    label: "environment-data:moorage-main-server:state",
    tag: WS_METHODS.moorageMainServerSubscribe,
  });
  const choose = createEnvironmentRpcCommand(app.runtime, {
    label: "environment-command:moorage-main-server:choose",
    tag: WS_METHODS.moorageMainServerChoose,
  });

  const serversAtom = Atom.make((get) =>
    [...get(app.presentationsAtom)].flatMap(([environmentId, { entry, connection }]) => {
      const capabilities = get(app.configValueAtom(environmentId))?.environment.capabilities;
      if (connection.phase !== "connected" || capabilities?.moorageMainServerChoice !== true)
        return [];
      const state = Option.getOrNull(AsyncResult.value(get(says({ environmentId, input: {} }))));
      return state === null ? [] : [{ environmentId, label: entry.target.label, state }];
    }),
  );
  const mattersAtom = Atom.make((get) => mainServerMatters(get(serversAtom))).pipe(
    Atom.withLabel("moorage-main-server-matters"),
  );

  /**
   * Tells each server it is about that this app can reach, the chosen one first, so they need not
   * hear it from each other. Null when one took it, else what to show.
   */
  async function answer(
    matter: MainServerMatter,
    chosen: EnvironmentId,
    m: M,
  ): Promise<{ readonly title: string; readonly detail: string } | null> {
    const connected = app.registry.get(serversAtom).map(({ environmentId }) => environmentId);
    const about = matter.kind === "ask" ? matter.servers : [matter.server];
    const reachable = about
      .map(({ environmentId }) => environmentId)
      .filter((id) => connected.includes(id));
    const told = [
      ...reachable.filter((id) => id === chosen),
      ...reachable.filter((id) => id !== chosen),
    ];
    let detail: string | null = null;
    let taken = false;
    for (const environmentId of told) {
      const result = await runAtomCommand(
        app.registry,
        choose,
        { environmentId, input: { environmentId: chosen } },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Success") taken = true;
      else detail ??= thrownErrorMessage(squashAtomCommandFailure(result), m);
    }
    return taken
      ? null
      : {
          title: m(msg("The main server was not changed")),
          detail: detail ?? m(msg("The server is not connected.")),
        };
  }

  return { mattersAtom, permissionAtom: choose.permissionAtom, answer };
}
