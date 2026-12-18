import {
  createBuildsEnvironmentAtoms,
  createBuildsSummariesAtom,
} from "@t3tools/client-runtime/state/builds";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export const buildsEnvironment = createBuildsEnvironmentAtoms(connectionAtomRuntime);

export const buildsSummariesAtom = createBuildsSummariesAtom({
  label: "web-builds-summaries",
  presentationsAtom: environmentPresentations.presentationsAtom,
  summaryAtom: buildsEnvironment.summary,
});
