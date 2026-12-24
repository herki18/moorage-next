import { useAtomValue } from "@effect/atom-react";
import { codeRefusalText, searchProjects } from "@t3tools/client-runtime/moorage-project-start";
import type { ProjectEntry } from "@t3tools/client-runtime/moorage-sample-work";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { useEffect, useRef, useState } from "react";

import { NOT_ARRIVED_MESSAGE } from "../features/projects/addProject.ts";
import { m } from "../i18n/messages.ts";
import { waitForProject } from "../state/projects.ts";
import { alert, chooseOption, dismissKeyboard } from "../ui/uikit.ts";
import { getCode, projectsToGetAtom } from "./products.ts";

/**
 * The Projects whose code is on no connected computer, as apps/mobile's hook of the same name.
 * Picking one asks for the computer when there is a choice, starts the clone and hands over the
 * folder it goes into.
 */
export function useProjectsToGet(
  searchText: string,
  onStarted: (folder: EnvironmentProject) => void,
) {
  const navigation = useNavigation();
  const { projects, computers } = useAtomValue(projectsToGetAtom);
  const [startingSlug, setStartingSlug] = useState<string | null>(null);
  const requestRef = useRef<object | null>(null);
  // The clone goes on, but a picker the person left opens nothing.
  useEffect(() => {
    const leave = () => {
      requestRef.current = null;
      setStartingSlug(null);
    };
    const offBlur = navigation.addListener("blur", leave);
    return () => {
      offBlur();
      requestRef.current = null;
    };
  }, [navigation]);

  const pick = async (project: ProjectEntry) => {
    if (requestRef.current !== null) return;
    const request = {};
    requestRef.current = request;
    dismissKeyboard();
    const title = m(msg`Get the code of ${{ name: project.name }}`);
    const computer =
      computers[
        computers.length === 1
          ? 0
          : await chooseOption(
              title,
              computers.map(({ label }) => ({ title: label, selected: false })),
            )
      ];
    if (requestRef.current !== request) return;
    if (computer === undefined) {
      requestRef.current = null;
      return;
    }
    setStartingSlug(project.slug);
    const started = await getCode(project, computer.environmentId);
    const folder = "ref" in started ? await waitForProject(started.ref) : null;
    if (requestRef.current !== request) return;
    requestRef.current = null;
    setStartingSlug(null);
    if (folder !== null) onStarted(folder);
    else
      alert(title, "ref" in started ? m(NOT_ARRIVED_MESSAGE) : codeRefusalText(started.refusal, m));
  };

  return {
    any: projects.length > 0,
    shown: searchProjects(projects, searchText),
    startingSlug,
    pick,
  };
}
