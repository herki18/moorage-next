/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { SAMPLE_PRODUCTS } from "@t3tools/client-runtime/moorage-sample-work";

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { ProductEntry } from "./data";
import { BROWSER_COPY_KEY } from "./oldBrowserProducts";
import { repositoryKey } from "./repository";
import { productsEnvironment, productsStateAtom, send, type ProductsState } from "./store";

interface OldProject {
  readonly slug: string;
  readonly name: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
}

interface OldProduct {
  readonly slug: string;
  readonly name: string;
  readonly areas: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<OldProject>;
}

function readBrowserCopy(): ReadonlyArray<OldProduct> | null {
  try {
    const saved = globalThis.localStorage?.getItem(BROWSER_COPY_KEY);
    const parsed: unknown = saved ? JSON.parse(saved) : null;
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<OldProduct>) : null;
  } catch {
    return null;
  }
}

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
function planCopy(old: ReadonlyArray<OldProduct>, server: ReadonlyArray<ProductEntry>): CopyPlan {
  const held = new Set(
    server.flatMap((product) =>
      product.projects.flatMap((project) => repositoryKey(project.repository) ?? []),
    ),
  );
  const products = old
    .filter((product) => !isUntouchedSample(product))
    .map((product) => ({
      old: product,
      existing: server.find((entry) => entry.name.toLowerCase() === product.name.toLowerCase()),
      projects: product.projects.filter((project) => {
        const key = repositoryKey(project.repository);
        return key !== null && !held.has(key);
      }),
    }))
    .filter(({ existing, projects }) => existing === undefined || projects.length > 0);
  return { products };
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
let copying = false;

/**
 * What came only from the sample list stays behind, and the browser's copy is removed afterwards. A
 * refusal for a name or repository the server already has counts as done; one because the server is
 * away is tried again.
 */
async function copyTo({ home, fresh, products }: ProductsState) {
  if (copying || !fresh || home.server === null) return;
  const old = readBrowserCopy();
  if (old === null) return;
  if (!appAtomRegistry.get(productsEnvironment.addProduct.permissionAtom(home.server.id))) return;
  copying = true;
  let madeProducts = 0;
  let madeProjects = 0;
  let again = false;
  const settled = (sent: { readonly problem: string; readonly error?: unknown }) => {
    const tag = (sent.error as { readonly _tag?: string } | undefined)?._tag;
    if (tag !== "MoorageProductRejectedError") again = true;
  };
  for (const { old: product, existing, projects } of planCopy(old, products).products) {
    let slug = existing?.slug;
    if (slug === undefined) {
      const sent = await send(productsEnvironment.addProduct, {
        name: product.name,
        areas: product.areas.filter((area) => area.trim() !== ""),
      });
      if ("problem" in sent) {
        settled(sent);
        continue;
      }
      slug = sent.value.slug;
      madeProducts += 1;
    }
    for (const project of projects) {
      const sent = await send(productsEnvironment.addProject, {
        product: slug,
        repository: project.repository,
        name: project.name,
        branch: project.branch || "main",
        setup: project.setup,
        checks: project.checks,
      });
      if ("problem" in sent) settled(sent);
      else madeProjects += 1;
    }
  }
  copying = false;
  if (again) return;
  globalThis.localStorage?.removeItem(BROWSER_COPY_KEY);
  if (madeProducts + madeProjects > 0)
    toastManager.add({
      type: "success",
      title: `Copied ${plural(madeProducts, "product")} and ${plural(madeProjects, "project")} from this browser to ${home.server.label}.`,
    });
}

let started = false;

/** Copies the Products this browser kept before the server did, once its list was read. */
export function copyBrowserProducts() {
  if (started) return;
  started = true;
  appAtomRegistry.subscribe(productsStateAtom, (state) => void copyTo(state), { immediate: true });
}
