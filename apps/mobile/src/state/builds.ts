import {
  EMPTY_AGGREGATED_BUILDS_SUMMARY,
  createBuildsEnvironmentAtoms,
  createBuildsSummariesAtom,
} from "@t3tools/client-runtime/state/builds";
import { createAgentMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-memory";
import { createThreadTitlesAtom } from "@t3tools/client-runtime/state/moorage-lines";
import { createStorageEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-storage";
import { createTurnsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-turns";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { mobilePreferencesAtom } from "./preferences";
import { environmentPresentations } from "./presentation";
import { environmentThreadShells } from "./threads";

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
  label: "mobile-builds-summaries",
  presentationsAtom: environmentPresentations.presentationsAtom,
  summaryAtom: buildsEnvironment.summary,
  turnsAtom: turnsEnvironment.counts,
});

export const buildsTabStatusAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const hidden = AsyncResult.isSuccess(preferences)
    ? preferences.value.hiddenNavigationTabs
    : undefined;
  if (hidden?.includes("builds")) {
    return EMPTY_AGGREGATED_BUILDS_SUMMARY;
  }
  return get(buildsSummariesAtom);
}).pipe(Atom.withLabel("mobile-builds-tab-status"));

export const threadTitlesAtom = createThreadTitlesAtom(
  environmentThreadShells.quietThreadShellAtom,
);
