import { codeFolderOf, writeHostFolders } from "@t3tools/client-runtime/moorage-code-folder";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";

import { SettingsSection } from "../features/settings/components/SettingsSection";
import { SettingSwitch } from "../features/settings/components/SettingSwitch";
import type { ScopedSettings } from "../features/settings/useScopedSettingsTargets";

export function CodeFolderSettingsSection(props: {
  readonly page: ScopedSettings;
  /** Opens the folder's form; null where no one computer's folder can be shown. */
  readonly folderRow: ReactNode;
  readonly footer: string | undefined;
}) {
  const gt = useGT();
  const { page } = props;
  return (
    <SettingsSection separated title={gt`Clones`} footer={props.footer}>
      {props.folderRow}
      <SettingSwitch
        page={{
          ...page,
          write: ({ ghqCloneLayout }) => writeHostFolders(page, ghqCloneLayout === true),
        }}
        setting="ghqCloneLayout"
        icon="list.bullet.indent"
        label={gt`Clone into host folders`}
        description={gt`Like ${{ path: "github.com/owner/repo" }}`}
        // A computer on the default has them on, whatever its setting says.
        isOn={(settings) => codeFolderOf(settings).hostFolders}
        patch={(on) => ({ ghqCloneLayout: on })}
      />
    </SettingsSection>
  );
}
