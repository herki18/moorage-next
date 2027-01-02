import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../state/registry.ts";
import { environmentSession } from "../state/server.ts";

const copiedLinkAppAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): string | null =>
    environmentId === null
      ? null
      : Option.match(get(environmentSession.preparedConnectionValueAtom(environmentId)), {
          onNone: () => null,
          onSome: (connection) => connection.httpBaseUrl,
        }),
  ),
);

/** The app that links copied here open: the one the thread's own server serves. Null while offline. */
export const copiedLinkApp = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(copiedLinkAppAtom(environmentId));

export const useCopiedLinkApp = (environmentId: EnvironmentId | null) =>
  useAtomValue(copiedLinkAppAtom(environmentId));
