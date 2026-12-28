/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { planCopy, productNamed, sendCopy, type OldProduct } from "./copyPlan";
import { BROWSER_COPY_KEY } from "./oldBrowserProducts";
import {
  productsEnvironment,
  productsStateAtom,
  readProducts,
  send,
  untilShown,
  type ProductsState,
} from "./store";

function readBrowserCopy(): ReadonlyArray<OldProduct> | null {
  try {
    const saved = globalThis.localStorage?.getItem(BROWSER_COPY_KEY);
    const parsed: unknown = saved ? JSON.parse(saved) : null;
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<OldProduct>) : null;
  } catch {
    return null;
  }
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

let copying = false;

/**
 * What came only from the sample list stays behind. The browser's copy is removed only once nothing
 * in it is left to send; until then the next change of the list tries again.
 */
async function copyTo({ home, fresh, products }: ProductsState) {
  if (copying || !fresh || home.server === null) return;
  const old = readBrowserCopy();
  if (old === null) return;
  if (!appAtomRegistry.get(productsEnvironment.addProduct.permissionAtom(home.server.id))) return;
  const environmentId = home.server.id;
  copying = true;
  try {
    const { madeProducts, madeProjects, complete } = await sendCopy(planCopy(old, products), {
      addProduct: (input) => send(productsEnvironment.addProduct, input),
      addProject: (input) => send(productsEnvironment.addProject, input),
      readProduct: async (name) => {
        appAtomRegistry.refresh(productsEnvironment.list({ environmentId, input: {} }));
        await untilShown((now) => productNamed(now, name) !== undefined);
        return productNamed(readProducts(), name);
      },
    });
    if (!complete) return;
    globalThis.localStorage?.removeItem(BROWSER_COPY_KEY);
    if (madeProducts + madeProjects > 0)
      toastManager.add({
        type: "success",
        title: `Copied ${plural(madeProducts, "product")} and ${plural(madeProjects, "project")} from this browser to ${home.server.label}.`,
      });
  } finally {
    copying = false;
  }
}

let started = false;

/** Copies the Products this browser kept before the server did, once its list was read. */
export function copyBrowserProducts() {
  if (started) return;
  started = true;
  appAtomRegistry.subscribe(productsStateAtom, (state) => void copyTo(state), { immediate: true });
}
