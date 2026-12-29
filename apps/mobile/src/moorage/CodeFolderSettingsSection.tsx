import {
  codeFolderOf,
  codeFolderPatchForHostFolders,
} from "@t3tools/client-runtime/moorage-code-folder";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";

import { SettingsSection } from "../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../features/settings/components/SettingsSwitchRow";

export function CodeFolderSettingsSection(props: {
  readonly baseDirectory: string | null;
  readonly ghqCloneLayout: boolean | null;
  readonly agentFolder: string | null;
  /** Opens the folder's form; null where no one computer's folder can be shown. */
  readonly folderRow: ReactNode;
  readonly footer: string | undefined;
  readonly hostFoldersDisabled: boolean;
  readonly hostFoldersManagedReason: string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const codeFolder =
    props.baseDirectory === null
      ? null
      : codeFolderOf({
          addProjectBaseDirectory: props.baseDirectory,
          ghqCloneLayout: props.ghqCloneLayout === true,
          agentFolder: props.agentFolder ?? "",
        });
  const subtitle = gt`Clones go to ${{ path: "github.com/owner/repo" }} under the code folder, like ${{ tool: "ghq" }}.`;

  return (
    <SettingsSection title={gt`Clones`} footer={props.footer}>
      {props.folderRow}
      <SettingsSwitchRow
        icon="list.bullet.indent"
        label={gt`Clone into host folders`}
        subtitle={
          props.hostFoldersManagedReason === undefined
            ? subtitle
            : gt`${{ subtitle }} ${{ reason: props.hostFoldersManagedReason }}`
        }
        value={codeFolder ? codeFolder.hostFolders : props.ghqCloneLayout}
        // With mixed folders a default computer would ignore the switch, so it waits for one folder.
        disabled={props.hostFoldersDisabled || codeFolder === null}
        onValueChange={(value) =>
          props.onChange(
            codeFolder
              ? codeFolderPatchForHostFolders(codeFolder, value)
              : { ghqCloneLayout: value },
          )
        }
      />
    </SettingsSection>
  );
}
