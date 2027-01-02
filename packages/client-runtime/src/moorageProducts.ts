import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { MoorageProduct } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkList } from "@t3tools/contracts/moorageWork";
import { msg, type M as MessageResolver } from "gt-i18n";

import type { ProductEntry, ProjectEntry } from "./moorageWorkShapes.ts";
import { workByPlace } from "./moorageWork.ts";

function monogramOf(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : name.slice(0, 2);
  return letters.toUpperCase();
}

const NONE: ReadonlyArray<never> = [];

/**
 * The server's Products as the app shows them, each Project with its Work Items and Milestones and
 * each Product with its Goals, as the same server keeps them. `work` is null until it was read.
 */
export function productEntriesOf(
  products: ReadonlyArray<MoorageProduct>,
  work: MoorageWorkList | null,
  now: number,
): ReadonlyArray<ProductEntry> {
  const kept = workByPlace(work, now);
  return products.map((product) => {
    const projects = product.projects.map((project): ProjectEntry => ({
      slug: project.slug,
      name: project.name,
      monogram: monogramOf(project.name),
      product: product.name,
      repository: project.repository,
      branch: project.branch,
      setup: project.setup,
      checks: project.checks,
      items: kept.items.get(project.slug) ?? NONE,
      milestones: kept.milestones.get(project.slug) ?? NONE,
      defaultCheckouts: project.defaultCheckouts ?? NONE,
      forgottenCheckouts: project.forgottenCheckouts ?? NONE,
      noDefaultOn: project.noDefaultOn ?? NONE,
      revision: project.revision,
    }));
    return {
      slug: product.slug,
      name: product.name,
      areas: product.areas,
      projects,
      goals: kept.goals.get(product.slug) ?? NONE,
      revision: product.revision,
    };
  });
}

/** A server the app is connected to, and whether it keeps Products: null until it has said. */
export interface ProductsServer {
  readonly id: EnvironmentId;
  readonly keepsProducts: boolean | null;
  /** The main server it asks, as it says itself. */
  readonly asks: EnvironmentId | null;
  /** Still connecting, so it may yet say that it keeps them. */
  readonly starting: boolean;
  /** A dev version, which is chosen only when no other server keeps Products. */
  readonly exampleWork: boolean;
}

/**
 * The one server whose Products every page shows: the primary when it keeps them (also while it
 * restarts), else the main server it asks, else the one used before, or the one that took over from it, else, once none is still connecting, the first keeper that
 * is not a dev version. It never moves on because the chosen one is away.
 */
export function chooseProductsHome(
  servers: ReadonlyArray<ProductsServer>,
  primary: EnvironmentId | null,
  remembered: EnvironmentId | null,
): { readonly home: EnvironmentId | null; readonly waiting: boolean } {
  const keeps = (id: EnvironmentId | null) =>
    servers.find((server) => server.id === id)?.keepsProducts;
  if (primary !== null) {
    const primaryKeeps = keeps(primary);
    if (primaryKeeps === true || (primaryKeeps === null && remembered === primary))
      return { home: primary, waiting: false };
    if (primaryKeeps === null) return { home: null, waiting: true };
  }
  /** Where a server that keeps none says they are, if this app can reach that one. */
  const askedBy = (id: EnvironmentId | null) => {
    const asks = servers.find((server) => server.id === id)?.asks ?? null;
    return asks !== null && keeps(asks) !== undefined && keeps(asks) !== false ? asks : null;
  };
  const asked = askedBy(primary) ?? (keeps(remembered) === false ? askedBy(remembered) : null);
  if (asked !== null) return { home: asked, waiting: false };
  const rememberedKeeps = keeps(remembered);
  if (remembered !== null && rememberedKeeps !== undefined && rememberedKeeps !== false)
    return { home: remembered, waiting: false };
  if (servers.some((server) => server.keepsProducts === null && server.starting))
    return { home: null, waiting: true };
  const keepers = servers.filter((server) => server.keepsProducts === true);
  const first = keepers.find((server) => !server.exampleWork) ?? keepers[0];
  return { home: first?.id ?? null, waiting: false };
}

/** A computer's line where the environments are shown, with the job it has for all of them. */
export const mainServerLine = (
  line: string,
  isMainServer: boolean,
  resolve: MessageResolver,
): string => (isMainServer ? `${resolve(msg("Main server"))} · ${line}` : line);

/**
 * Whether "Story 12" in a thread there means this main server's item: on that server itself, and on
 * one whose agents ask it. Any other server's threads name other things.
 */
export const usesWorkOf = (
  mainServer: EnvironmentId | null,
  environmentId: EnvironmentId,
  config: { readonly environment: ExecutionEnvironmentDescriptor } | null | undefined,
): boolean =>
  mainServer !== null &&
  (mainServer === environmentId || config?.environment.capabilities.moorageAsks === mainServer);
