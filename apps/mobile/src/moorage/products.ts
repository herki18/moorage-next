import { useAtomValue } from "@effect/atom-react";
import { chooseProductsHome, productEntriesOf } from "@t3tools/client-runtime/moorage-products";
import { repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import type { ProductEntry } from "@t3tools/client-runtime/moorage-sample-work";
import { createMoorageProductsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-products";
import { createMoorageSkillsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-skills";
import { createMoorageWorkEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-work";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageProductsList } from "@t3tools/contracts/moorageProducts";
import type { MoorageWorkList } from "@t3tools/contracts/moorageWork";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { loadPreferences, savePreferencesPatch } from "../persistence/imperative";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";

/**
 * The Products and Projects of the one server that keeps them, chosen as on the web (see
 * MOORAGE.md). The phone has no server of its own; the one it chose is kept across starts.
 */
const productsEnvironment = createMoorageProductsEnvironmentAtoms(connectionAtomRuntime);
/** Work Items, Milestones and Goals, kept on the same server as the Products. */
export const workEnvironment = createMoorageWorkEnvironmentAtoms(connectionAtomRuntime);
/** Skills, kept on the same server as the Products; `forThread` asks the thread's own server. */
export const skillsEnvironment = createMoorageSkillsEnvironmentAtoms(connectionAtomRuntime, {
  threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
});

const rememberedHomeAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);
const hydratedAtom = Atom.make(false).pipe(Atom.keepAlive);

void loadPreferences()
  .then(({ moorageProductsHome }) => {
    if (moorageProductsHome !== undefined && appAtomRegistry.get(rememberedHomeAtom) === null)
      appAtomRegistry.set(rememberedHomeAtom, EnvironmentId.make(moorageProductsHome));
  })
  .catch(() => undefined)
  .finally(() => appAtomRegistry.set(hydratedAtom, true));

const capabilitiesOf = (get: Atom.AtomContext, environmentId: EnvironmentId) =>
  get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities ?? null;

const homeAtom = Atom.make((get) => {
  if (!get(hydratedAtom)) return { home: null, waiting: true };
  const servers = [...get(environmentPresentations.presentationsAtom)];
  return chooseProductsHome(
    servers.map(([id, presentation]) => {
      const capabilities = capabilitiesOf(get, id);
      return {
        id,
        keepsProducts: capabilities === null ? null : capabilities.moorageProducts === true,
        starting: presentation.connection.phase === "connecting",
        exampleWork: capabilities?.moorageExampleWork === true,
      };
    }),
    null,
    get(rememberedHomeAtom),
  );
});

export interface MobileProducts {
  readonly products: ReadonlyArray<ProductEntry>;
  /** Nothing to show yet, but there may be: the list waits instead of saying it is empty. */
  readonly loading: boolean;
}

const NONE: ReadonlyArray<ProductEntry> = [];
const NO_WORK = {};
const entriesCache = new WeakMap<
  MoorageProductsList,
  WeakMap<object, ReadonlyArray<ProductEntry>>
>();

const entriesOf = (list: MoorageProductsList, work: MoorageWorkList | null) => {
  const byWork = entriesCache.get(list) ?? new WeakMap<object, ReadonlyArray<ProductEntry>>();
  entriesCache.set(list, byWork);
  const products = byWork.get(work ?? NO_WORK) ?? productEntriesOf(list.products, work, Date.now());
  byWork.set(work ?? NO_WORK, products);
  return products;
};

/** The server that keeps Products and Work, once it is known. */
export const workHomeAtom = Atom.make((get) => get(homeAtom).home);

export interface SkillsHome {
  readonly environmentId: EnvironmentId | null;
  readonly name: string;
  /**
   * "none" when no server keeps skills, "away" while the one that does can't be reached: what it
   * said last may still show then.
   */
  readonly state: "waiting" | "none" | "away" | "here";
}

const NO_SKILLS_HOME: SkillsHome = { environmentId: null, name: "", state: "none" };

export const skillsHomeAtom = Atom.make((get): SkillsHome => {
  const { home, waiting } = get(homeAtom);
  if (home === null) return waiting ? { ...NO_SKILLS_HOME, state: "waiting" } : NO_SKILLS_HOME;
  const capabilities = capabilitiesOf(get, home);
  if (capabilities !== null && capabilities.moorageSkills !== true) return NO_SKILLS_HOME;
  const presentation = get(environmentPresentations.presentationsAtom).get(home);
  const { phase, error } = presentation?.connection ?? { phase: "offline", error: null };
  // A short reconnect, as after every return to the app, is no reason to say the server is away.
  const coming = phase === "connecting" || (phase === "reconnecting" && error === null);
  const state =
    phase === "connected" && capabilities !== null
      ? "here"
      : phase === "connected" || coming
        ? "waiting"
        : "away";
  const name = presentation?.entry.target.label ?? "";
  const before = Option.getOrNull(get.self<SkillsHome>());
  return before?.environmentId === home && before.state === state && before.name === name
    ? before
    : { environmentId: home, name, state };
});

/** Whether a server can say which skills its threads get. An older one can't even be asked. */
export const answersThreadSkillsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => capabilitiesOf(get, environmentId)?.moorageThreadSkills === true),
);

export const productsAtom = Atom.make((get): MobileProducts => {
  const { home, waiting } = get(homeAtom);
  if (home === null) return { products: NONE, loading: waiting };
  const result = get(productsEnvironment.list({ environmentId: home, input: {} }));
  const list = Option.getOrNull(AsyncResult.value(result));
  if (list === null) return { products: NONE, loading: true };
  // A server from before Work was kept answers without it; while it is away, the kept copy shows.
  const capabilities = capabilitiesOf(get, home);
  const keepsWork = capabilities === null || capabilities.moorageWork === true;
  const work = keepsWork
    ? Option.getOrNull(
        AsyncResult.value(get(workEnvironment.list({ environmentId: home, input: {} }))),
      )
    : null;
  const products = entriesOf(list, work);
  const loading = keepsWork && work === null;
  const before = Option.getOrNull(get.self<MobileProducts>());
  return before?.products === products && before.loading === loading
    ? before
    : { products, loading };
});

const repositoriesAtom = Atom.make((get): ReadonlyArray<string> => {
  const keys = get(productsAtom).products.flatMap((product) =>
    product.projects.flatMap((project) => repositoryKey(project.repository) ?? []),
  );
  const before = Option.getOrNull(get.self<ReadonlyArray<string>>());
  return before !== null &&
    before.length === keys.length &&
    before.every((key, index) => key === keys[index])
    ? before
    : keys;
});

appAtomRegistry.subscribe(
  homeAtom,
  ({ home }) => {
    if (home === null || home === appAtomRegistry.get(rememberedHomeAtom)) return;
    appAtomRegistry.set(rememberedHomeAtom, home);
    void savePreferencesPatch({ moorageProductsHome: home }).catch(() => undefined);
  },
  { immediate: true },
);

export const useProducts = () => useAtomValue(productsAtom);

/** The keys of the Projects' repositories, which the pull request and issue lists never hide. */
export const useProjectRepositories = () => useAtomValue(repositoriesAtom);
