import { useAtomValue } from "@effect/atom-react";
import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { createCodeArrivedAtom } from "@t3tools/client-runtime/state/moorage-project-start";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { projectCloneAtom } from "../state/projectClones.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { vcsEnvironment } from "../state/vcs.ts";

const codeArrivedAtom = Atom.family((key: string) => {
  const ref = parseScopedProjectKey(key);
  return createCodeArrivedAtom(
    projectCloneAtom(ref?.environmentId ?? null, ref?.projectId ?? null),
  );
});
const NO_PROJECT = Atom.make(false);

/** Whether the project's clone has finished, which also reads its branches again. */
export function useCodeArrived(project: EnvironmentProject | null): boolean {
  const environmentId = project?.environmentId;
  const cwd = project?.workspaceRoot;
  const arrived = useAtomValue(
    project === null
      ? NO_PROJECT
      : codeArrivedAtom(
          scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }),
        ),
  );
  // Branches listed while the project was cloning are empty, on the server's snapshot too.
  useEffect(() => {
    if (!arrived || environmentId === undefined || !cwd) return;
    void runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshLocalStatusForPicker,
      { environmentId, input: { cwd } },
      { reportFailure: false },
    );
  }, [arrived, cwd, environmentId]);
  return arrived;
}
