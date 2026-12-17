import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { resolvePastedPath } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useGT } from "gt-react";
import { useRef } from "react";

import { ScopedSwitch } from "~/components/settings/ScopedSwitch";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";

function MakeAsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { target } = useSettingsScope();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["freshFolderMakeAs"]);
  const value = target
    ? (resolveProjectSettings(target.settings, null).settings.freshFolderMakeAs ?? "copy")
    : null;
  const labels = {
    copy: gt`Full copy`,
    worktree: gt`Worktree`,
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["freshFolderMakeAs"]}
      mixed={mixed}
      {...searchableSetting("fresh-folder-make-as")}
      description={gt`Full copy: its own clone, works on any branch and shares nothing. Worktree: shares the project's history, so it is smaller and quicker to make.`}
      control={
        <Select
          value={mixed ? null : value}
          onValueChange={(next) => {
            if (next === "copy" || next === "worktree") updateSettings({ freshFolderMakeAs: next });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Make fresh folders as`}>
            <SelectValue>
              {(selected: string | null) =>
                selected === "copy" || selected === "worktree"
                  ? labels[selected]
                  : gt({ context: "values differ across targets" })`Mixed`
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="copy">{labels.copy}</SelectItem>
            <SelectItem value="worktree">{labels.worktree}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function LocationRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["freshFoldersDirectory"]);
  const edited = useRef(false);
  const draft = useRef("");
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  return (
    <SettingsRow
      serverScoped
      settingKeys={["freshFoldersDirectory"]}
      {...searchableSetting("fresh-folder-location")}
      description={gt`Leave empty to use threads/ inside this computer's code folder.`}
      resetAction={
        mixed || settings.freshFoldersDirectory !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset fresh folder location to default`}
            onClick={() => updateSettings({ freshFoldersDirectory: "" })}
          />
        ) : null
      }
      control={
        <Input
          key={`${scopeKey}:${mixed}:${settings.freshFoldersDirectory}`}
          aria-label={gt`Fresh folder location`}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={mixed ? gt`Mixed` : gt`Default`}
          defaultValue={mixed ? "" : settings.freshFoldersDirectory}
          onFocus={(event) => {
            draft.current = event.target.value;
          }}
          onChange={(event) => {
            edited.current = true;
            draft.current = resolvePastedPath(draft.current, event.target.value);
            event.target.value = draft.current;
          }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (edited.current && (mixed || value !== settings.freshFoldersDirectory))
              updateSettings({ freshFoldersDirectory: value });
            edited.current = false;
          }}
        />
      }
    />
  );
}

/**
 * Settings → Worktrees: whether new threads start in a fresh folder of their own on each
 * computer, and how those folders are made. Shown only where every computer in scope makes them.
 */
export function FreshFolderSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.moorageFreshFolders !== true,
    )
  )
    return null;
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  return (
    <SettingsSection id="fresh-folders" title={gt`Fresh folders`}>
      <SettingsRow
        serverScoped
        settingKeys={["freshFolderPerThread"]}
        {...searchableSetting("fresh-folder-per-thread")}
        description={gt`New threads start in a folder of their own, made from the latest main. You can still pick the current checkout or another thread's folder. Off: threads start the way T3 Code starts them. The cleanup rules below cover fresh folders made as worktrees; full copies stay until you delete them.`}
        resetAction={
          settings.freshFolderPerThread !== DEFAULT_UNIFIED_SETTINGS.freshFolderPerThread ? (
            <SettingResetButton
              ariaLabel={gt`Reset fresh folder for each thread to default`}
              onClick={() =>
                updateSettings({
                  freshFolderPerThread: DEFAULT_UNIFIED_SETTINGS.freshFolderPerThread,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["freshFolderPerThread"]}
            checked={settings.freshFolderPerThread}
            onCheckedChange={(checked) =>
              updateSettings({ freshFolderPerThread: Boolean(checked) })
            }
            aria-label={gt`Fresh folder for each thread`}
          />
        }
      />
      <MakeAsRow />
      {isProjectScope ? null : <LocationRow />}
    </SettingsSection>
  );
}
