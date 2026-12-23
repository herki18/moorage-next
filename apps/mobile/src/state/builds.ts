import {
  EMPTY_AGGREGATED_BUILDS_SUMMARY,
  createBuildsEnvironmentAtoms,
  createBuildsSummariesAtom,
} from "@t3tools/client-runtime/state/builds";
import { createTurnsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-turns";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { mobilePreferencesAtom } from "./preferences";
import { environmentPresentations } from "./presentation";

export const buildsEnvironment = createBuildsEnvironmentAtoms(connectionAtomRuntime);

export const turnsEnvironment = createTurnsEnvironmentAtoms(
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
