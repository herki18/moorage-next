import { useAtomValue } from "@effect/atom-react";
import { wrongBranchText } from "@t3tools/client-runtime/moorage-main-folder";
import {
  createMisplacedProjects,
  type MisplacedProject,
} from "@t3tools/client-runtime/state/moorage-thread-folders";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import * as Dialog from "../components/ui/Dialog";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { appAtomRegistry } from "../state/atom-registry";
import { environmentProjects } from "../state/projects";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { projectsAtom } from "./products";
import { threadFoldersEnvironment } from "./startAnyway";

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
  const gt = useGT();
  return computers.map(({ environmentId, label }) => (
    <ComputerSection
      key={environmentId}
      environmentId={environmentId}
      title={
        computers.length > 1 ? gt`Project folders · ${{ environment: label }}` : gt`Project folders`
      }
    />
  ));
}

function ComputerSection(props: { readonly environmentId: EnvironmentId; readonly title: string }) {
  const misplaced = useAtomValue(misplacedProjectsAtom(props.environmentId));
  const mayChange = useEnvironmentScope(props.environmentId, AuthSourceControlWriteScope);
  if (misplaced.length === 0) return null;
  return (
    <SettingsSection title={props.title}>
      {misplaced.map((project) => (
        <MisplacedRow key={project.slug} project={project} mayChange={mayChange} />
      ))}
    </SettingsSection>
  );
}

function MisplacedRow({
  project,
  mayChange,
}: {
  readonly project: MisplacedProject;
  readonly mayChange: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [working, setWorking] = useState(false);
  const start = async () => {
    setWorking(true);
    const { title, detail } = await putBack(project, m);
    setWorking(false);
    Dialog.alert(title, detail ?? undefined);
  };
  return (
    <View className="gap-3 px-4 py-3">
      <View className="gap-1">
        <Text className="text-base font-medium text-foreground">{project.name}</Text>
        <Text className="text-sm text-foreground-muted">{wrongBranchText(project.wrong, m)}</Text>
      </View>
      <Button
        size="compact"
        label={gt`Put back on ${{ branch: project.wrong.expected }}`}
        disabled={!mayChange}
        loading={working}
        onPress={() => void start()}
      />
    </View>
  );
}
