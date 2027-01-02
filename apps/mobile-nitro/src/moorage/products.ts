import { productEntriesOf } from "@t3tools/client-runtime/moorage-products";
import {
  createMoorageProductsEnvironmentAtoms,
  createPhoneProductsHomeAtom,
} from "@t3tools/client-runtime/state/moorage-products";
import { createProjectStartAtoms } from "@t3tools/client-runtime/state/moorage-project-start";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentPresentations, environmentShell } from "../state/environments.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../state/preferences.ts";
import { projectEnvironment } from "../state/projects.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { environmentSession, serverEnvironment } from "../state/server.ts";
import { sourceControlEnvironment } from "../state/sourceControl.ts";
import { workspaceConnections } from "../state/threadList.ts";
import { environmentProjects } from "../state/threads.ts";

/** The Projects of the one server that keeps them, chosen as in apps/mobile (see MOORAGE.md). */
const productsEnvironment = createMoorageProductsEnvironmentAtoms(connectionAtomRuntime);

/** The server that keeps them, once it is known. */
export const homeAtom = Atom.map(
  createPhoneProductsHomeAtom({
    presentationsAtom: environmentPresentations.presentationsAtom,
    configValueAtom: serverEnvironment.configValueAtom,
    rememberedAtom: Atom.map(preferencesAtom, ({ moorageProductsHome }) =>
      moorageProductsHome === null ? null : EnvironmentId.make(moorageProductsHome),
    ),
  }),
  ({ home }) => home,
);

export const projectsAtom = Atom.make((get) => {
  const home = get(homeAtom);
  if (home === null) return [];
  const list = AsyncResult.getOrElse(
    get(productsEnvironment.list({ environmentId: home, input: {} })),
    () => null,
  );
  // This app shows no Work, so the Projects come without theirs.
  return productEntriesOf(list?.products ?? [], null, 0).flatMap((product) => product.projects);
});

appAtomRegistry.subscribe(
  homeAtom,
  (home) => {
    if (home === null || home === readPreferences().moorageProductsHome) return;
    void savePreferences({ moorageProductsHome: home }).catch(() => undefined);
  },
  { immediate: true },
);

export const { projectsToGetAtom, getCode, watchFoundCheckouts } = createProjectStartAtoms({
  registry: appAtomRegistry,
  homeAtom,
  projectsAtom,
  foldersAtom: environmentProjects.projectsAtom,
  environmentsAtom: workspaceConnections.environmentsAtom,
  hasSnapshotAtom: environmentShell.hasSnapshotAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  projectClones: sourceControlEnvironment.projectClones,
  startProjectClone: sourceControlEnvironment.startProjectClone,
  claimDefaultCheckout: productsEnvironment.claimDefaultCheckout,
  productsList: productsEnvironment.list,
  newProjectId: () => ProjectId.make(randomUUID()),
  readFile: projectEnvironment.readFile,
  updateProject: projectEnvironment.update,
});
