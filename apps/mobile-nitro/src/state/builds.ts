import {
  EMPTY_AGGREGATED_BUILDS_SUMMARY,
  createBuildsEnvironmentAtoms,
  createBuildsSummariesAtom,
} from "@t3tools/client-runtime/state/builds";
import { createAgentMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-memory";
import { createThreadTitlesAtom } from "@t3tools/client-runtime/state/moorage-lines";
import { createStorageEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-storage";
import { createTurnsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-turns";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";
import { preferencesAtom } from "./preferences.ts";
import { environmentThreadShells } from "./threads.ts";

export const buildsEnvironment = createBuildsEnvironmentAtoms(connectionAtomRuntime);

export const memoryEnvironment = createAgentMemoryEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

export const turnsEnvironment = createTurnsEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

export const storageEnvironment = createStorageEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

const buildsSummariesAtom = createBuildsSummariesAtom({
  label: "mobile-nitro-builds-summaries",
  presentationsAtom: environmentPresentations.presentationsAtom,
  summaryAtom: buildsEnvironment.summary,
  turnsAtom: turnsEnvironment.counts,
});

export const buildsTabStatusAtom = Atom.make((get) => {
  const preferences = get(preferencesAtom);
  if (preferences.hiddenNavigationTabs.includes("builds")) {
    return EMPTY_AGGREGATED_BUILDS_SUMMARY;
  }
  return get(buildsSummariesAtom);
}).pipe(Atom.withLabel("mobile-nitro-builds-tab-status"));

export const threadTitlesAtom = createThreadTitlesAtom(
  environmentThreadShells.quietThreadShellAtom,
);
