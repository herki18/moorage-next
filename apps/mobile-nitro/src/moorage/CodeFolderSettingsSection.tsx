import { codeFolderOf, writeHostFolders } from "@t3tools/client-runtime/moorage-code-folder";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";

import { SettingSwitch } from "../features/settings/SettingSwitch.tsx";
import type { ScopedSettings } from "../features/settings/useScopedSettingsTargets.ts";
import { useMessages } from "../i18n/messages.ts";
import { GroupedSection } from "../ui/Grouped.tsx";

export function CodeFolderSettingsSection(props: {
  readonly page: ScopedSettings;
  /** Opens the folder's form; null where no one computer's folder can be shown. */
  readonly folderRow: ReactNode;
  readonly footer: string | undefined;
}) {
  const m = useMessages();
  const { page } = props;
  return (
    <GroupedSection
      separated
      title={m(msg("Clones"))}
      {...(props.footer === undefined ? {} : { footer: props.footer })}
    >
      {props.folderRow}
      <SettingSwitch
        page={{
          ...page,
          write: ({ ghqCloneLayout }) => writeHostFolders(page, ghqCloneLayout === true),
        }}
        setting="ghqCloneLayout"
        icon="list.bullet.indent"
        title={m(msg("Clone into host folders"))}
        description={m(msg`Like ${{ path: "github.com/owner/repo" }}`)}
        // A computer on the default has them on, whatever its setting says.
        isOn={(settings) => codeFolderOf(settings).hostFolders}
        patch={(on) => ({ ghqCloneLayout: on })}
      />
    </GroupedSection>
  );
}
