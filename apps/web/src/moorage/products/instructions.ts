import { useAtomValue } from "@effect/atom-react";
import { createMoorageInstructionsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-instructions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageInstructions,
  MoorageInstructionsDecideInput,
  MoorageInstructionsOwner,
} from "@t3tools/contracts/moorageInstructions";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import type { ProductEntry } from "./data";
import { send, useProductsState } from "./store";

export const instructionsEnvironment =
  createMoorageInstructionsEnvironmentAtoms(connectionAtomRuntime);

/** False for a server from before instructions; null while it is not known. */
const answersInstructionsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null ? null : config.environment.capabilities.moorageInstructions === true;
  }),
);
const NOWHERE = Atom.make(null);

export const useAnswersInstructions = (environmentId: EnvironmentId | null) =>
  useAtomValue(environmentId === null ? NOWHERE : answersInstructionsAtom(environmentId));

/** The server that keeps Products, once it is there and new enough to keep instructions. */
function useInstructionsHome() {
  const { server } = useProductsState().home;
  const answers = useAnswersInstructions(server?.id ?? null);
  return {
    environmentId: answers === true ? (server?.id ?? null) : null,
    tooOld: answers === false,
  };
}

export function useInstructions(owner: MoorageInstructionsOwner) {
  const { environmentId, tooOld } = useInstructionsHome();
  const read = useEnvironmentQuery(
    environmentId === null
      ? null
      : instructionsEnvironment.get({ environmentId, input: { owner } }),
  );
  return { ...read, environmentId, tooOld };
}

export function useInstructionsVersion(owner: MoorageInstructionsOwner, version: number | null) {
  const { environmentId } = useInstructionsHome();
  return useEnvironmentQuery(
    environmentId === null || version === null
      ? null
      : instructionsEnvironment.version({ environmentId, input: { owner, version } }),
  );
}

export const saveInstructions = (
  owner: MoorageInstructionsOwner,
  text: string,
  expectedVersion: number,
): Promise<
  { readonly value: MoorageInstructions } | { readonly problem: string; readonly error?: unknown }
> => send(instructionsEnvironment.save, { owner, text, expectedVersion });

export const decideSuggestion = (input: MoorageInstructionsDecideInput) =>
  send(instructionsEnvironment.decide, input);

/** How many suggestions wait for a person on a Product, its Projects included, or on a Project. */
export function useWaitingSuggestions() {
  const { environmentId } = useInstructionsHome();
  const { data } = useEnvironmentQuery(
    environmentId === null ? null : instructionsEnvironment.waiting({ environmentId, input: {} }),
  );
  const owners = data?.owners ?? [];
  const on = (kind: "product" | "project", slug: string) =>
    owners.find((owner) => owner.kind === kind && owner.slug === slug)?.count ?? 0;
  return {
    onProject: (slug: string) => on("project", slug),
    onProduct: (product: ProductEntry) =>
      product.projects.reduce(
        (sum, project) => sum + on("project", project.slug),
        on("product", product.slug),
      ),
  };
}
