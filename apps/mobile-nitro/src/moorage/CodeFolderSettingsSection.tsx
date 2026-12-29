import {
  codeFolderOf,
  codeFolderPatchForHostFolders,
} from "@t3tools/client-runtime/moorage-code-folder";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";

import { useMessages } from "../i18n/messages.ts";
import { ToggleRow } from "../features/settings/controls.tsx";
import { GroupedSection } from "../ui/Grouped.tsx";

export function CodeFolderSettingsSection(props: {
  readonly baseDirectory: string | null;
  readonly ghqCloneLayout: boolean | null;
  readonly agentFolder: string | null;
  /** Opens the folder's form; null where no one computer's folder can be shown. */
  readonly folderRow: ReactNode;
  readonly footer: string | undefined;
  readonly projectSelected: boolean;
  readonly hostFoldersDisabled: boolean;
  readonly hostFoldersManagedReason: string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const codeFolder =
    props.baseDirectory === null
      ? null
      : codeFolderOf({
          addProjectBaseDirectory: props.baseDirectory,
          ghqCloneLayout: props.ghqCloneLayout === true,
          agentFolder: props.agentFolder ?? "",
        });

  return (
    <GroupedSection
      title={m(msg("Clones"))}
      {...(props.footer === undefined ? {} : { footer: props.footer })}
    >
      {props.folderRow}
      <ToggleRow
        title={m(msg("Clone into host folders"))}
        description={
          props.hostFoldersManagedReason ??
          (props.projectSelected
            ? m(msg("Environment-wide setting. Select All projects to change it."))
            : m(
                msg`Clones go to ${{ path: "github.com/owner/repo" }} under the code folder, like ${{ tool: "ghq" }}.`,
              ))
        }
        value={codeFolder ? codeFolder.hostFolders : props.ghqCloneLayout}
        // With mixed folders a default computer would ignore the switch, so it waits for one folder.
        disabled={props.hostFoldersDisabled || codeFolder === null}
        onChange={(value) =>
          props.onChange(
            codeFolder
              ? codeFolderPatchForHostFolders(codeFolder, value)
              : { ghqCloneLayout: value },
          )
        }
      />
    </GroupedSection>
  );
}
