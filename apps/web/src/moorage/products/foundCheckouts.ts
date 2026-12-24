import { appAtomRegistry } from "~/rpc/atomRegistry";
import { subscribeProjects } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { adoptFoundCheckouts } from "./firstStart";
import { allProjects, productsStateAtom, readMayChangeProducts } from "./store";

function adoptFound() {
  const { products, fresh } = appAtomRegistry.get(productsStateAtom);
  if (fresh && readMayChangeProducts()) adoptFoundCheckouts(allProjects(products));
}

/** Takes over the folders of Projects that were on a computer already, for as long as the app is open. */
export function watchFoundCheckouts() {
  const stops = [
    appAtomRegistry.subscribe(productsStateAtom, adoptFound),
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adoptFound),
    subscribeProjects(adoptFound),
  ];
  adoptFound();
  return () => {
    for (const stop of stops) stop();
  };
}
