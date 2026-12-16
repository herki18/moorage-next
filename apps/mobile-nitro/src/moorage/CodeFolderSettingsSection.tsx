import {
  codeFolderOf,
  codeFolderPatchForHostFolders,
  codeFolderPatchForPath,
  DEFAULT_CODE_FOLDER,
} from "@t3tools/client-runtime/moorage-code-folder";
import type { ServerSettingsPatch } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { ToggleRow } from "../features/settings/controls.tsx";
import { Button } from "../ui/Button.tsx";
import { GroupedSection } from "../ui/Grouped.tsx";
import { useTheme } from "../ui/theme.ts";

export function CodeFolderSettingsSection(props: {
  readonly baseDirectory: string | null;
  readonly ghqCloneLayout: boolean | null;
  readonly folderDisabled: boolean;
  readonly hostFoldersDisabled: boolean;
  readonly projectSelected: boolean;
  readonly folderManagedReason: string | undefined;
  readonly hostFoldersManagedReason: string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const codeFolder =
    props.baseDirectory === null
      ? null
      : codeFolderOf({
          addProjectBaseDirectory: props.baseDirectory,
          ghqCloneLayout: props.ghqCloneLayout === true,
        });

  const draft = useRef<{ text: string; over: string | null } | null>(null);
  const onChangeRef = useRef(props.onChange);
  const savedRef = useRef({ baseDirectory: props.baseDirectory, codeFolder });
  useEffect(() => {
    onChangeRef.current = props.onChange;
    savedRef.current = { baseDirectory: props.baseDirectory, codeFolder };
  });

  const [dirty, setDirty] = useState(false);

  const edit = (text: string) => {
    const saved = savedRef.current.baseDirectory;
    draft.current = { text, over: saved };
    setDirty(saved === null || text.trim() !== saved);
  };

  const take = (): ServerSettingsPatch => {
    const current = draft.current;
    draft.current = null;
    setDirty(false);
    const saved = savedRef.current.baseDirectory;
    if (current === null || current.over !== saved) return {};
    const trimmed = current.text.trim();
    if (saved !== null && trimmed === saved) return {};
    if (savedRef.current.codeFolder !== null) {
      return codeFolderPatchForPath(savedRef.current.codeFolder, trimmed);
    }
    return trimmed.length === 0
      ? { addProjectBaseDirectory: "", ghqCloneLayout: false }
      : { addProjectBaseDirectory: trimmed };
  };

  useEffect(
    () => () => {
      const current = draft.current;
      draft.current = null;
      const saved = savedRef.current.baseDirectory;
      if (current === null || current.over !== saved) return;
      const trimmed = current.text.trim();
      if (saved !== null && trimmed === saved) return;
      const patch =
        savedRef.current.codeFolder !== null
          ? codeFolderPatchForPath(savedRef.current.codeFolder, trimmed)
          : trimmed.length === 0
            ? { addProjectBaseDirectory: "", ghqCloneLayout: false }
            : { addProjectBaseDirectory: trimmed };
      onChangeRef.current(patch);
    },
    [],
  );

  const folderDescription =
    props.folderManagedReason ??
    (props.projectSelected
      ? m(msg("Environment-wide setting. Select All projects to change it."))
      : codeFolder?.isDefault === true
        ? m(
            msg`Using default (${{ folder: codeFolder.folder }}) with host folders on. Leave empty to use the default.`,
          )
        : m(
            msg`Where Project repositories are cloned on this computer. Leave empty to use the default (${{ folder: DEFAULT_CODE_FOLDER }}).`,
          ));

  const hostFoldersDescription =
    props.hostFoldersManagedReason ??
    (props.projectSelected
      ? m(msg("Environment-wide setting. Select All projects to change it."))
      : m(
          msg`Clones go to ${{ path: "github.com/owner/repo" }} under the code folder, like ${{ tool: "ghq" }}.`,
        ));

  return (
    <GroupedSection title={m(msg("Clones"))}>
      <View
        key={`code-folder:${props.baseDirectory ?? "mixed"}`}
        layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
      >
        <View
          layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
        >
          <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
            {m(msg("Code folder"))}
          </Text>
          {codeFolder?.isDefault === true ? (
            <Text fontSize={12} color={theme.secondary}>
              {m(msg("Default"))}
            </Text>
          ) : props.baseDirectory === null ? (
            <Text fontSize={12} color={theme.secondary}>
              {m(msg("Mixed"))}
            </Text>
          ) : null}
        </View>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {folderDescription}
        </Text>
        <View
          layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
          style={{ background: theme.inputBackground, cornerRadius: 12 }}
        >
          <TextInput
            defaultValue={props.baseDirectory ?? ""}
            placeholder={codeFolder ? codeFolder.folder : m(msg("Mixed"))}
            onTextChanged={(change) => edit(change.text)}
            onBeforeTextChange={(e) => (props.folderDisabled ? e.text : e.proposedText)}
            layout={{ minHeight: 36 }}
          />
        </View>
        {dirty ? (
          <View layout={{ alignItems: "flex-end" }}>
            <Button
              label={m(msg("Save folder"))}
              tone="secondary"
              disabled={props.folderDisabled}
              onPress={() => {
                const patch = take();
                if (Object.keys(patch).length > 0) props.onChange(patch);
              }}
            />
          </View>
        ) : null}
      </View>
      <ToggleRow
        title={m(msg("Clone into host folders"))}
        description={hostFoldersDescription}
        value={codeFolder ? codeFolder.hostFolders : props.ghqCloneLayout}
        disabled={props.hostFoldersDisabled}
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
