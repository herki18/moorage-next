import { checkoutOn, checkoutsOf } from "@t3tools/client-runtime/moorage-project-start";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, subscribeProjects } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { adoptFound } from "./firstStart";
import { allProjects, productsStateAtom, readMayChangeProducts } from "./store";

/** Computers a Project's folder was looked for on, so each is asked once while the app is open. */
const asked = new Set<string>();

/**
 * Folders that were on a computer before the Project was, such as a person's own clone, become the
 * Project's as soon as both are known. Their new threads then get a worktree each in every app, and
 * no agent has a reason to switch the branch of the folder itself.
 */
function adoptFoundCheckouts() {
  const { products, fresh } = appAtomRegistry.get(productsStateAtom);
  if (!fresh || !readMayChangeProducts()) return;
  const folders = readProjects();
  // Its settings say whether a workspace was chosen there.
  const computers = appAtomRegistry.get(environmentServerConfigsAtom);
  for (const project of allProjects(products)) {
    const checkouts = checkoutsOf([project], folders);
    for (const environmentId of new Set(checkouts.map((checkout) => checkout.environmentId))) {
      const key = `${environmentId}:${project.slug}`;
      if (
        asked.has(key) ||
        !computers.has(environmentId) ||
        project.noDefaultOn?.includes(environmentId) ||
        project.defaultCheckouts?.some((kept) => kept.environmentId === environmentId)
      )
        continue;
      const checkout = checkoutOn(environmentId, checkouts, [project]);
      if (checkout === undefined) continue;
      asked.add(key);
      void adoptFound(project, checkout);
    }
  }
}

/** For as long as the app is open. */
export function watchFoundCheckouts() {
  const stops = [
    appAtomRegistry.subscribe(productsStateAtom, adoptFoundCheckouts),
    appAtomRegistry.subscribe(environmentServerConfigsAtom, adoptFoundCheckouts),
    subscribeProjects(adoptFoundCheckouts),
  ];
  adoptFoundCheckouts();
  return () => {
    for (const stop of stops) stop();
  };
}
