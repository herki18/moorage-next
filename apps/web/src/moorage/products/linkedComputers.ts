import { useAtomValue } from "@effect/atom-react";
import { createMoorageCopiesEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-copies";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import type { ProductsHome } from "./store";

const copiesEnvironment = createMoorageCopiesEnvironmentAtoms(connectionAtomRuntime);

/** An older server that keeps Products sends none and has no answer. */
const sendsCopiesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .moorageCopies !== undefined,
  ),
);
const NOWHERE = Atom.make(false);

/** The computers linked to the server that keeps Products, with what each has. None while it is away. */
export function useLinkedComputers({ server, connected }: ProductsHome) {
  const id = server?.id ?? null;
  const answers = useAtomValue(id === null ? NOWHERE : sendsCopiesAtom(id));
  const { data } = useEnvironmentQuery(
    id === null || !answers || !connected
      ? null
      : copiesEnvironment.sent({ environmentId: id, input: {} }),
  );
  return data?.computers ?? [];
}
