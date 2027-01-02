import { SAMPLE_PRODUCTS } from "@t3tools/client-runtime/moorage-sample-work";
import type {
  MoorageAddProductInput,
  MoorageAddProjectInput,
} from "@t3tools/contracts/moorageProducts";

import type { ProductEntry } from "./data";
import { repositoryKey } from "./repository";

interface OldProject {
  readonly slug: string;
  readonly name: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
}

export interface OldProduct {
  readonly slug: string;
  readonly name: string;
  readonly areas: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<OldProject>;
}

/** As the server tells names apart. */
const folded = (name: string) => name.trim().normalize("NFC").toLowerCase();

export const productNamed = (products: ReadonlyArray<ProductEntry>, name: string) =>
  products.find((entry) => folded(entry.name) === folded(name));

const sameProject = (left: OldProject, right: OldProject) =>
  left.slug === right.slug &&
  left.name === right.name &&
  left.repository === right.repository &&
  left.branch === right.branch &&
  left.setup === right.setup &&
  left.checks === right.checks;

/** Exactly as the built-in sample list has it: nobody made or changed it in this browser. */
function isUntouchedSample(product: OldProduct): boolean {
  const sample = SAMPLE_PRODUCTS.find((entry) => entry.slug === product.slug);
  return (
    sample !== undefined &&
    sample.name === product.name &&
    sample.areas.join("\n") === product.areas.join("\n") &&
    sample.projects.length === product.projects.length &&
    sample.projects.every((project, index) => sameProject(project, product.projects[index]!))
  );
}

interface CopyPlan {
  /** A Product to make, or one the server already has by that name to add to. */
  readonly products: ReadonlyArray<{
    readonly old: OldProduct;
    readonly existing: ProductEntry | undefined;
    readonly projects: ReadonlyArray<OldProject>;
  }>;
}

/** What the server does not have yet, leaving out what came only from the sample list. */
export function planCopy(
  old: ReadonlyArray<OldProduct>,
  server: ReadonlyArray<ProductEntry>,
): CopyPlan {
  const held = new Set(
    server.flatMap((product) =>
      product.projects.flatMap((project) => repositoryKey(project.repository) ?? []),
    ),
  );
  const products = old
    .filter((product) => !isUntouchedSample(product))
    .map((product) => ({
      old: product,
      existing: productNamed(server, product.name),
      projects: product.projects.filter((project) => {
        const key = repositoryKey(project.repository);
        return key !== null && !held.has(key);
      }),
    }))
    .filter(({ existing, projects }) => existing === undefined || projects.length > 0);
  return { products };
}

/** The server's reason when it refused for good, rather than being away. */
function refusal({ error }: { readonly problem: string; readonly error?: unknown }) {
  const { _tag, reason } = (error ?? {}) as { readonly _tag?: string; readonly reason?: string };
  return _tag === "MoorageProductRejectedError" ? reason : undefined;
}

/** An answer without a value says why. */
type Answer<A> = { readonly value: A } | { readonly problem: string; readonly error?: unknown };

export interface CopyServer {
  readonly addProduct: (
    input: MoorageAddProductInput,
  ) => Promise<Answer<{ readonly slug: string }>>;
  readonly addProject: (input: MoorageAddProjectInput) => Promise<Answer<unknown>>;
  /** The Product it has by this name now, also when the app had not read it yet. */
  readonly readProduct: (name: string) => Promise<ProductEntry | undefined>;
}

/** Sends what the server lacks. `complete` once it has every project, or refused it for good. */
export async function sendCopy({ products }: CopyPlan, server: CopyServer) {
  let madeProducts = 0;
  let madeProjects = 0;
  let complete = true;
  for (const { old, existing, projects } of products) {
    let slug = existing?.slug;
    if (slug === undefined) {
      const sent = await server.addProduct({
        name: old.name,
        areas: old.areas.filter((area) => area.trim() !== ""),
      });
      if ("value" in sent) {
        slug = sent.value.slug;
        madeProducts += 1;
      } else if (refusal(sent) === "name-taken") {
        // Made by an earlier try that did not get to all its projects.
        slug = (await server.readProduct(old.name))?.slug;
      } else if (refusal(sent) !== undefined) continue;
      if (slug === undefined) {
        complete = false;
        continue;
      }
    }
    for (const project of projects) {
      const sent = await server.addProject({
        product: slug,
        repository: project.repository,
        name: project.name,
        branch: project.branch || "main",
        setup: project.setup,
        checks: project.checks,
      });
      if ("value" in sent) madeProjects += 1;
      else if (refusal(sent) === undefined) complete = false;
    }
  }
  return { madeProducts, madeProjects, complete };
}
