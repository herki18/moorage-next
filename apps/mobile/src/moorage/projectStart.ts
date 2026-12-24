import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { codeRefusalText, searchProjects } from "@t3tools/client-runtime/moorage-project-start";
import type { ProjectEntry } from "@t3tools/client-runtime/moorage-sample-work";
import {
  type CodeComputer,
  createProjectStartAtoms,
} from "@t3tools/client-runtime/state/moorage-project-start";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react-native";
import { useCallback, useRef, useState } from "react";

import * as Dialog from "../components/ui/Dialog";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "../state/atom-registry";
import { waitForProject } from "../state/entities";
import { environmentProjects, projectEnvironment } from "../state/projects";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";
import { environmentShell } from "../state/shell";
import { sourceControlEnvironment } from "../state/sourceControl";
import { updateComposerDraftSettings } from "../state/use-composer-drafts";
import { workspaceConnections } from "../state/workspace";
import { productsAtom, productsEnvironment, workHomeAtom } from "./products";

const projectStart = createProjectStartAtoms({
  registry: appAtomRegistry,
  homeAtom: workHomeAtom,
  projectsAtom: Atom.map(productsAtom, ({ products }) =>
    products.flatMap((product) => product.projects),
  ),
  foldersAtom: environmentProjects.projectsAtom,
  environmentsAtom: workspaceConnections.environmentsAtom,
  hasSnapshotAtom: environmentShell.hasSnapshotAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  projectClones: sourceControlEnvironment.projectClones,
  startProjectClone: sourceControlEnvironment.startProjectClone,
  claimDefaultCheckout: productsEnvironment.claimDefaultCheckout,
  newProjectId: () => ProjectId.make(uuidv4()),
  readFile: projectEnvironment.readFile,
  updateProject: projectEnvironment.update,
});
const { projectsToGetAtom, getCode } = projectStart;
export const { watchFoundCheckouts } = projectStart;

/** The server keeps a first message while the code is cloned only for a worktree of its own. */
export function startInWorktree(draftKey: string) {
  updateComposerDraftSettings(draftKey, {
    workspaceSelection: { mode: "worktree", branch: null, worktreePath: null },
  });
}

/**
 * The Projects whose code is on no connected computer. Picking one asks for the computer when there
 * is a choice, starts the clone and hands over the folder it goes into.
 */
export function useProjectsToGet(
  searchText: string,
  onStarted: (folder: EnvironmentProject, signal: AbortSignal) => Promise<void>,
) {
  const gt = useGT();
  const m = useMessages();
  const { projects, computers } = useAtomValue(projectsToGetAtom);
  const [startingSlug, setStartingSlug] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  // The clone goes on, but a picker the person left opens nothing.
  useFocusEffect(
    useCallback(
      () => () => {
        requestRef.current?.abort();
        requestRef.current = null;
        setStartingSlug(null);
      },
      [],
    ),
  );

  const start = async (project: ProjectEntry, { environmentId }: CodeComputer) => {
    if (requestRef.current !== null) return;
    const request = new AbortController();
    requestRef.current = request;
    setStartingSlug(project.slug);
    const started = await getCode(project, environmentId);
    const folder = "ref" in started ? await waitForProject(started.ref, 15_000) : null;
    if (request.signal.aborted) return;
    if (folder !== null) await onStarted(folder, request.signal);
    else
      Dialog.alert(
        gt`Get the code of ${{ name: project.name }}`,
        "ref" in started
          ? gt`The project was created but has not reached this device yet. It will appear in the project list once the connection catches up.`
          : codeRefusalText(started.refusal, m),
      );
    if (requestRef.current !== request) return;
    requestRef.current = null;
    setStartingSlug(null);
  };

  return {
    any: projects.length > 0,
    shown: searchProjects(projects, searchText),
    startingSlug,
    pick: (project: ProjectEntry) => {
      if (computers.length === 1) return void start(project, computers[0]!);
      void Dialog.choose(
        gt`Get the code of ${{ name: project.name }}`,
        computers.map((computer) => ({
          text: computer.label,
          onPress: () => void start(project, computer),
        })),
      );
    },
  };
}
