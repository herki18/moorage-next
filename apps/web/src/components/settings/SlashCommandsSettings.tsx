import { useAtomValue } from "@effect/atom-react";
import {
  isSlashMenuCommandShown,
  setSlashMenuCommandsShown,
} from "@t3tools/client-runtime/providerSkills";
import {
  buildSlashCommandRows,
  filterSlashCommandRows,
  slashCommandRowSource,
  type SlashCommandRow,
} from "@t3tools/client-runtime/slashCommandSettings";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { useDeferredValue, useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { slashCommandCatalogAtom } from "../../state/slashCommandCatalog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsGroup } from "./SettingsGroup";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { SettingsSearchInput } from "./SettingsSearchInput";
import { useSearchableSetting } from "./settingsSearch";

function ShowSkillsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const showSkills = useClientSettings((settings) => settings.showSkillsInSlashMenu);
  return (
    <SettingsRow
      {...searchableSetting("skills-in-slash-menu")}
      description={gt`Also include skills in the / command menu. Skills always appear when you type $.`}
      resetAction={
        showSkills !== DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu ? (
          <SettingResetButton
            ariaLabel={gt`Reset skills in slash menu to default`}
            onClick={() =>
              void updateClientSettings({
                showSkillsInSlashMenu: DEFAULT_UNIFIED_SETTINGS.showSkillsInSlashMenu,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={showSkills}
          onCheckedChange={(checked) =>
            void updateClientSettings({ showSkillsInSlashMenu: Boolean(checked) })
          }
          aria-label={gt`Show skills in slash menu`}
        />
      }
    />
  );
}

function SlashCommandSection({
  title,
  rows,
  overrides,
  onShownChange,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<SlashCommandRow>;
  readonly overrides: Readonly<Record<string, boolean>>;
  readonly onShownChange: (rows: ReadonlyArray<SlashCommandRow>, shown: boolean) => void;
}) {
  const gt = useGT();
  if (rows.length === 0) return null;
  return (
    <SettingsSection title={title}>
      {rows.map((row) => (
        <SettingsRow
          key={row.key}
          title={<span className="font-mono wrap-anywhere">{row.label}</span>}
          description={
            row.description ? (
              <span className="line-clamp-2 wrap-anywhere">{row.description}</span>
            ) : null
          }
          status={slashCommandRowSource(row) || null}
          control={
            <Switch
              checked={isSlashMenuCommandShown(overrides, row.name)}
              onCheckedChange={(checked) => onShownChange([row], Boolean(checked))}
              aria-label={gt`Show ${{ command: row.label }} in slash menu`}
            />
          }
        />
      ))}
    </SettingsSection>
  );
}

export function SlashCommandsSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const overrides = useClientSettings((settings) => settings.slashMenuCommands);
  const showSkills = useClientSettings((settings) => settings.showSkillsInSlashMenu);
  const catalog = useAtomValue(slashCommandCatalogAtom);
  const { isPending } = catalog;
  const rows = buildSlashCommandRows(catalog, overrides, m);
  const [query, setQuery] = useState("");
  const shownQuery = useDeferredValue(query);

  const ownRows = filterSlashCommandRows(rows.own, shownQuery);
  const commandRows = filterSlashCommandRows(rows.commands, shownQuery);
  const skillRows = showSkills ? filterSlashCommandRows(rows.skills, shownQuery) : [];
  const matchingRows = [...ownRows, ...commandRows, ...skillRows];
  const shownCount = matchingRows.filter((row) =>
    isSlashMenuCommandShown(overrides, row.name),
  ).length;
  const filtering = shownQuery.trim().length > 0;

  const setShown = (changed: ReadonlyArray<SlashCommandRow>, shown: boolean) =>
    void updateClientSettings({
      slashMenuCommands: setSlashMenuCommandsShown(
        overrides,
        changed.map((row) => row.name),
        shown,
      ),
    });

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchableSetting("slash-commands")}
        description={gt`Choose what the / menu lists. A command you turn off still works when you type its full name.`}
        headerAction={
          Object.keys(overrides).length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void updateClientSettings({ slashMenuCommands: {} })}
            >
              <T>Reset to defaults</T>
            </Button>
          ) : null
        }
      >
        <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4">
          <SettingsSearchInput
            label={gt`Search slash commands`}
            query={query}
            onChange={setQuery}
          />
          <Button
            variant="outline"
            disabled={isPending || shownCount === matchingRows.length}
            onClick={() => setShown(matchingRows, true)}
          >
            {filtering ? gt`Turn on matches` : gt`Turn on all`}
          </Button>
          <Button
            variant="outline"
            disabled={isPending || shownCount === 0}
            onClick={() => setShown(matchingRows, false)}
          >
            {filtering ? gt`Turn off matches` : gt`Turn off all`}
          </Button>
        </div>
        <ShowSkillsRow />
      </SettingsSection>

      <SlashCommandSection
        title="T3 Code"
        rows={ownRows}
        overrides={overrides}
        onShownChange={setShown}
      />
      <SlashCommandSection
        title={gt`Provider commands`}
        rows={commandRows}
        overrides={overrides}
        onShownChange={setShown}
      />
      <SlashCommandSection
        title={gt`Skills`}
        rows={skillRows}
        overrides={overrides}
        onShownChange={setShown}
      />

      {filtering && matchingRows.length === 0 ? (
        <SettingsGroup>
          <div className="px-4 py-12 text-center text-sm text-muted-foreground">
            <T>No slash commands match your search.</T>
          </div>
        </SettingsGroup>
      ) : null}
      {isPending ? (
        <p role="status" className="px-3 text-xs text-muted-foreground sm:px-4">
          <T>Loading…</T>
        </p>
      ) : !filtering && rows.commands.length === 0 && rows.skills.length === 0 ? (
        <p className="px-3 text-xs text-muted-foreground sm:px-4">
          <T>Provider commands and skills appear here once an enabled provider reports them.</T>
        </p>
      ) : null}
    </SettingsPageContainer>
  );
}
