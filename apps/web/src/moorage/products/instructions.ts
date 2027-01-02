import { useAtomValue } from "@effect/atom-react";
import { createMoorageInstructionsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-instructions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageInstructions,
  MoorageInstructionsDecideInput,
  MoorageInstructionsOwner,
  MoorageInstructionsWaiting,
} from "@t3tools/contracts/moorageInstructions";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { environmentQueryDataAtom, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import type { ProductEntry } from "./data";
import { productsAtom, productsStateAtom, send, useProductsState } from "./store";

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

const instructionsServerAtom = Atom.make((get) => {
  const { server } = get(productsStateAtom).home;
  return server !== null && get(answersInstructionsAtom(server.id)) === true ? server.id : null;
});

/** A Product or Project with suggestions that wait, and where a person decides on them. */
export interface WaitingOwner {
  readonly kind: MoorageInstructionsOwner["kind"];
  readonly slug: string;
  readonly name: string;
  readonly count: number;
  readonly suggestions: NonNullable<MoorageInstructionsWaiting["owners"][number]["suggestions"]>;
  readonly search: { readonly product: string; readonly productProject: string | undefined };
}
const NONE_WAIT: ReadonlyArray<WaitingOwner> = [];

const waitingOwnersAtom = Atom.make((get): ReadonlyArray<WaitingOwner> => {
  const environmentId = get(instructionsServerAtom);
  if (environmentId === null) return NONE_WAIT;
  const waiting = get(
    environmentQueryDataAtom(instructionsEnvironment.waiting({ environmentId, input: {} })),
  );
  if (waiting === null || waiting.owners.length === 0) return NONE_WAIT;
  const products = get(productsAtom);
  return waiting.owners.flatMap(({ kind, slug, count, suggestions = [] }) => {
    const product = products.find((entry) =>
      kind === "product"
        ? entry.slug === slug
        : entry.projects.some((project) => project.slug === slug),
    );
    if (product === undefined) return [];
    const project = product.projects.find((entry) => kind === "project" && entry.slug === slug);
    const { name } = project ?? product;
    const search = { product: product.slug, productProject: project?.slug };
    return [{ kind, slug, name, count, suggestions, search }];
  });
}).pipe(Atom.withEquality(Equal.equals));

/** The chat reads it too, which redraws only when a suggestion comes or goes. */
export const useWaitingOwners = () => useAtomValue(waitingOwnersAtom);

/** Leads to one suggestion on the page of its Product or Project. */
export const suggestionHash = (id: number) => `suggestion-${id}`;

/** How many suggestions wait for a person on a Product, its Projects included, or on a Project. */
export function useWaitingSuggestions() {
  const owners = useWaitingOwners();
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
