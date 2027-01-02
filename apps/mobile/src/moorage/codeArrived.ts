import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { createCodeArrivedAtom } from "@t3tools/client-runtime/state/moorage-project-start";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect } from "react";

import { projectCloneAtom } from "../state/projectClones";
import { vcsEnvironment } from "../state/vcs";

const codeArrivedAtom = Atom.family((key: string) => createCodeArrivedAtom(projectCloneAtom(key)));
const NO_PROJECT = Atom.make(false);

/** Whether the project's clone has finished, which also reads its branches again. */
export function useCodeArrived(project: EnvironmentProject | null): boolean {
  const registry = useContext(RegistryContext);
  const environmentId = project?.environmentId;
  const cwd = project?.workspaceRoot;
  const arrived = useAtomValue(
    project === null
      ? NO_PROJECT
      : codeArrivedAtom(
          scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }),
        ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- branches listed while the project was cloning are empty; reload them past the server's snapshot when the clone finishes
  useEffect(() => {
    if (!arrived || environmentId === undefined || !cwd) return;
    void runAtomCommand(
      registry,
      vcsEnvironment.refreshLocalStatusForPicker,
      { environmentId, input: { cwd } },
      { reportFailure: false },
    );
  }, [arrived, cwd, environmentId, registry]);
  return arrived;
}
