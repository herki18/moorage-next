import {
  createBuildsEnvironmentAtoms,
  createBuildsSummariesAtom,
} from "@t3tools/client-runtime/state/builds";
import { createAgentMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-memory";
import { createThreadTitlesAtom } from "@t3tools/client-runtime/state/moorage-lines";
import { createStorageEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-storage";
import { createTurnsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-turns";

import { connectionAtomRuntime } from "../connection/runtime";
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

export const buildsSummariesAtom = createBuildsSummariesAtom({
  label: "web-builds-summaries",
  presentationsAtom: environmentPresentations.presentationsAtom,
  summaryAtom: buildsEnvironment.summary,
  turnsAtom: turnsEnvironment.counts,
});

export const threadTitlesAtom = createThreadTitlesAtom(
  environmentThreadShells.quietThreadShellAtom,
);
