import { useAtomValue } from "@effect/atom-react";
import { wrongBranchText } from "@t3tools/client-runtime/moorage-main-folder";
import {
  createMisplacedProjects,
  type MisplacedProject,
} from "@t3tools/client-runtime/state/moorage-thread-folders";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { SETTINGS_SECTION_GAP, TextBlock } from "../features/settings/controls.tsx";
import { useMessages } from "../i18n/messages.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../state/server.ts";
import { environmentProjects } from "../state/threads.ts";
import { Button } from "../ui/Button.tsx";
import { GroupedSection } from "../ui/Grouped.tsx";
import { alert } from "../ui/uikit.ts";
import { projectsAtom } from "./products.ts";
import { threadFoldersEnvironment } from "./startAnyway.ts";

const { misplacedProjectsAtom, putBack } = createMisplacedProjects({
  registry: appAtomRegistry,
  threadFolders: threadFoldersEnvironment,
  projectsAtom,
  foldersAtom: environmentProjects.projectsAtom,
  configValueAtom: serverEnvironment.configValueAtom,
});

interface Computer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** The Projects whose own folder on these computers is on the wrong branch. Nothing when all are right. */
export function WrongBranchSections({
  computers,
}: {
  readonly computers: ReadonlyArray<Computer>;
}) {
  const m = useMessages();
  // One page block, so it spaces its own sections like SettingsPage does.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {computers.map(({ environmentId, label }) => (
        <ComputerSection
          key={environmentId}
          environmentId={environmentId}
          title={
            computers.length > 1
              ? m(msg`Project folders · ${{ environment: label }}`)
              : m(msg("Project folders"))
          }
        />
      ))}
    </View>
  );
}

function ComputerSection(props: { readonly environmentId: EnvironmentId; readonly title: string }) {
  const misplaced = useAtomValue(misplacedProjectsAtom(props.environmentId));
  const mayChange = useEnvironmentScope(props.environmentId, AuthSourceControlWriteScope);
  if (misplaced.length === 0) return null;
  return (
    <GroupedSection title={props.title}>
      {misplaced.map((project) => (
        <MisplacedRow key={project.slug} project={project} mayChange={mayChange} />
      ))}
    </GroupedSection>
  );
}

function MisplacedRow({
  project,
  mayChange,
}: {
  readonly project: MisplacedProject;
  readonly mayChange: boolean;
}) {
  const m = useMessages();
  const [working, setWorking] = useState(false);
  const start = async () => {
    setWorking(true);
    const { title, detail } = await putBack(project, m);
    setWorking(false);
    alert(title, detail ?? "");
  };
  return (
    <View>
      <TextBlock title={project.name} lines={[wrongBranchText(project.wrong, m)]} />
      <View
        layout={{ alignItems: "flex-start", paddingLeft: 18, paddingRight: 18, paddingBottom: 14 }}
      >
        <Button
          label={
            working
              ? m(msg("Putting back…"))
              : m(msg`Put back on ${{ branch: project.wrong.expected }}`)
          }
          disabled={!mayChange || working}
          onPress={() => void start()}
        />
      </View>
    </View>
  );
}
