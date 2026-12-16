import {
  codeFolderOf,
  codeFolderPatchForHostFolders,
  codeFolderPatchForPath,
  DEFAULT_CODE_FOLDER,
} from "@t3tools/client-runtime/moorage-code-folder";
import type { ServerSettingsPatch } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../components/ui/AppText";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../features/settings/components/SettingsSwitchRow";

export function CodeFolderSettingsSection(props: {
  readonly baseDirectory: string | null;
  readonly ghqCloneLayout: boolean | null;
  readonly folderDisabled: boolean;
  readonly hostFoldersDisabled: boolean;
  readonly folderManagedReason: string | undefined;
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
        });

  const draft = useRef<{ text: string; over: string | null } | null>(null);
  const edit = (text: string) => {
    draft.current = { text, over: props.baseDirectory };
  };
  const take = (): ServerSettingsPatch => {
    const current = draft.current;
    draft.current = null;
    if (current === null || current.over !== props.baseDirectory) return {};
    const trimmed = current.text.trim();
    if (props.baseDirectory !== null && trimmed === props.baseDirectory) return {};
    if (codeFolder !== null) {
      return codeFolderPatchForPath(codeFolder, trimmed);
    }
    return trimmed.length === 0
      ? { addProjectBaseDirectory: "", ghqCloneLayout: false }
      : { addProjectBaseDirectory: trimmed };
  };
  const commit = () => {
    const patch = take();
    if (Object.keys(patch).length > 0) props.onChange(patch);
  };
  const saveOnExit = useEffectEvent(commit);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves unsent code folder draft to server settings when the section unmounts
  useEffect(() => () => saveOnExit(), []);

  const folderSubtitleBase =
    codeFolder?.isDefault === true
      ? gt`Using default (${{ folder: codeFolder.folder }}) with host folders on. Leave empty to use the default.`
      : gt`Where Project repositories are cloned on this computer. Leave empty to use the default (${{ folder: DEFAULT_CODE_FOLDER }}).`;
  const folderSubtitle =
    props.folderManagedReason === undefined
      ? folderSubtitleBase
      : gt`${{ subtitle: folderSubtitleBase }} ${{ reason: props.folderManagedReason }}`;

  const hostFoldersSubtitleBase = gt`Clones go to ${{ path: "github.com/owner/repo" }} under the code folder, like ${{ tool: "ghq" }}.`;
  const hostFoldersSubtitle =
    props.hostFoldersManagedReason === undefined
      ? hostFoldersSubtitleBase
      : gt`${{ subtitle: hostFoldersSubtitleBase }} ${{ reason: props.hostFoldersManagedReason }}`;

  return (
    <SettingsSection title={gt`Clones`}>
      <View className="gap-2 px-4 py-3">
        <View className="flex-row items-center justify-between gap-2">
          <Text className="text-base font-medium text-foreground">
            <T>Code folder</T>
          </Text>
          {codeFolder?.isDefault === true ? (
            <Text className="text-xs text-foreground-muted">
              <T>Default</T>
            </Text>
          ) : props.baseDirectory === null ? (
            <Text className="text-xs text-foreground-muted">
              <T>Mixed</T>
            </Text>
          ) : null}
        </View>
        <Text className="text-sm text-foreground-muted">{folderSubtitle}</Text>
        <AppTextInput
          key={props.baseDirectory ?? "mixed"}
          accessibilityLabel={gt`Code folder`}
          onChangeText={edit}
          defaultValue={props.baseDirectory ?? ""}
          placeholder={codeFolder ? codeFolder.folder : gt`Mixed`}
          editable={!props.folderDisabled}
          autoCapitalize="none"
          autoCorrect={false}
          className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
          onEndEditing={commit}
        />
      </View>
      <SettingsSwitchRow
        icon="folder"
        label={gt`Clone into host folders`}
        subtitle={hostFoldersSubtitle}
        value={codeFolder ? codeFolder.hostFolders : props.ghqCloneLayout}
        disabled={props.hostFoldersDisabled}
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
