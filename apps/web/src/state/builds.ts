import {
  createBuildsEnvironmentAtoms,
  shouldShowBuildsMark,
} from "@t3tools/client-runtime/state/builds";
import type { BuildQueueMode, BuildsSummary, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export const buildsEnvironment = createBuildsEnvironmentAtoms(connectionAtomRuntime);

export interface EnvironmentBuildsSummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
  readonly summary: BuildsSummary | null;
}

export interface AggregatedBuildsSummary {
  readonly environments: ReadonlyArray<EnvironmentBuildsSummary>;
  readonly anyInstalled: boolean;
  readonly showMark: boolean;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly anyPaused: boolean;
  readonly anyDraining: boolean;
  readonly anyOff: boolean;
  readonly activeMode: BuildQueueMode | null;
}

export const buildsSummariesAtom = Atom.make((get): AggregatedBuildsSummary => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const environments: Array<EnvironmentBuildsSummary> = [];
  let anyInstalled = false;
  let showMark = false;
  let runningCount = 0;
  let waitingCount = 0;
  let anyPaused = false;
  let anyDraining = false;
  let anyOff = false;
  let activeMode: BuildQueueMode | null = null;

  for (const [environmentId, presentation] of presentations) {
    const isConnected = presentation.connection.phase === "connected";
    const summary = isConnected
      ? AsyncResult.getOrElse(
          get(buildsEnvironment.summary({ environmentId, input: {} })),
          () => null,
        )
      : null;

    environments.push({
      environmentId,
      label: presentation.entry.target.label,
      isConnected,
      summary,
    });

    if (summary === null) continue;
    if (summary.state !== "not-installed") {
      anyInstalled = true;
    }
    if (shouldShowBuildsMark(summary)) {
      showMark = true;
    }
    if (summary.state === "ok") {
      runningCount += summary.runningCount;
      waitingCount += summary.waitingCount;
      if (summary.mode === "paused") anyPaused = true;
      else if (summary.mode === "draining") anyDraining = true;
      else if (summary.mode === "off") anyOff = true;
      if (activeMode === null && summary.mode !== null) {
        activeMode = summary.mode;
      }
    }
  }

  return {
    environments,
    anyInstalled,
    showMark,
    runningCount,
    waitingCount,
    anyPaused,
    anyDraining,
    anyOff,
    activeMode,
  };
}).pipe(Atom.withLabel("web-builds-summaries"));
