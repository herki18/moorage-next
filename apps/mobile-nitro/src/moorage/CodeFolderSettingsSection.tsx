import {
  codeFolderOf,
  codeFolderPatchForHostFolders,
  codeFolderPatchForPath,
} from "@t3tools/client-runtime/moorage-code-folder";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { ToggleRow } from "../features/settings/controls.tsx";
import { Button } from "../ui/Button.tsx";
import { GroupedSection } from "../ui/Grouped.tsx";
import { useTheme } from "../ui/theme.ts";

export function CodeFolderSettingsSection(props: {
  readonly baseDirectory: string | null;
  readonly ghqCloneLayout: boolean | null;
  /** The folder is each computer's own, so it is shown only while one computer is selected. */
  readonly agentFolder: string | null;
  readonly oneComputer: boolean;
  readonly folderDisabled: boolean;
  readonly hostFoldersDisabled: boolean;
  readonly projectSelected: boolean;
  readonly folderManagedReason: string | undefined;
  readonly hostFoldersManagedReason: string | undefined;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const agentFolder = props.agentFolder ?? "";
  const codeFolder =
    props.baseDirectory === null
      ? null
      : codeFolderOf({
          addProjectBaseDirectory: props.baseDirectory,
          ghqCloneLayout: props.ghqCloneLayout === true,
          agentFolder,
        });
  const defaultFolder = codeFolderOf({
    addProjectBaseDirectory: "",
    ghqCloneLayout: false,
    agentFolder,
  }).folder;

  const draft = useRef<{ text: string; over: string | null } | null>(null);
  const [dirty, setDirty] = useState(false);

  const edit = (text: string) => {
    draft.current = { text, over: props.baseDirectory };
    setDirty(props.baseDirectory === null || text.trim() !== props.baseDirectory);
  };

  const take = (): ServerSettingsPatch => {
    const current = draft.current;
    draft.current = null;
    if (current === null || current.over !== props.baseDirectory) return {};
    const trimmed = current.text.trim();
    if (props.baseDirectory !== null && trimmed === props.baseDirectory) return {};
    return codeFolderPatchForPath(codeFolder, trimmed);
  };
  const commit = () => {
    setDirty(false);
    const patch = take();
    if (Object.keys(patch).length > 0) props.onChange(patch);
  };
  const saveOnExit = useEffectEvent(() => {
    const patch = take();
    if (Object.keys(patch).length > 0) props.onChange(patch);
  });
  // Saves an unsent code folder draft when the section unmounts.
  useEffect(() => () => saveOnExit(), []);

  const folderDescription =
    props.folderManagedReason ??
    (props.projectSelected
      ? m(msg("Environment-wide setting. Select All projects to change it."))
      : codeFolder?.isDefault === true
        ? m(
            msg`Using default (${{ folder: codeFolder.folder }}) with host folders on. Leave empty to use the default.`,
          )
        : m(
            msg`Where Project repositories are cloned on this computer. Leave empty to use the default (${{ folder: defaultFolder }}).`,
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
      {props.oneComputer ? (
        <View
          key={`code-folder:${props.baseDirectory ?? ""}`}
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
              placeholder={codeFolder?.folder ?? ""}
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
                onPress={commit}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      <ToggleRow
        title={m(msg("Clone into host folders"))}
        description={hostFoldersDescription}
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
