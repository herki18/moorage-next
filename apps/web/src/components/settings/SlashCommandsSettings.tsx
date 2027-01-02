import { useAtomValue } from "@effect/atom-react";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import {
  isSlashMenuCommandShown,
  setSlashMenuCommandsShown,
} from "@t3tools/client-runtime/providerSkills";
import {
  AGENT_SKILLS_DESCRIPTION,
  agentSkillSwitch,
  buildSlashCommandRows,
  filterSlashCommandRows,
  slashCommandRowSource,
  type SlashCommandRow,
  writeAgentSkill,
} from "@t3tools/client-runtime/slashCommandSettings";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useDeferredValue, useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { slashCommandCatalogAtom } from "../../state/slashCommandCatalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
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

interface RowProps {
  readonly row: SlashCommandRow;
  readonly shown: boolean;
  readonly onShownChange: (shown: boolean) => void;
}

function CommandRow({
  row,
  note,
  control,
}: {
  readonly row: SlashCommandRow;
  readonly note?: string | null | undefined;
  readonly control: ReactNode;
}) {
  const source = slashCommandRowSource(row);
  return (
    <SettingsRow
      title={<span className="font-mono wrap-anywhere">{row.label}</span>}
      description={
        row.description ? (
          <span className="line-clamp-2 wrap-anywhere">{row.description}</span>
        ) : null
      }
      status={
        source || note ? (
          <>
            {source}
            {note ? <span className="block">{note}</span> : null}
          </>
        ) : null
      }
      control={control}
    />
  );
}

function PlainCommandRow({ row, shown, onShownChange }: RowProps) {
  const gt = useGT();
  return (
    <CommandRow
      row={row}
      control={
        <Switch
          checked={shown}
          onCheckedChange={(checked) => onShownChange(Boolean(checked))}
          aria-label={gt`Show ${{ command: row.label }} in slash menu`}
        />
      }
    />
  );
}

function LabelledSwitch({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
      <span aria-hidden>{label}</span>
      {children}
    </span>
  );
}

/** What the menu can list and agents can start. Turned off for agents, nobody can use it. */
function SkillRow({ row, shown, onShownChange, inMenu }: RowProps & { readonly inMenu: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [pending, setPending] = useState<{ readonly on: boolean; readonly busy: boolean } | null>(
    null,
  );
  const agents = agentSkillSwitch(row, m);
  // Keeps showing what was picked until every environment reports it back.
  if (pending !== null && !pending.busy && !agents?.writes(pending.on).length) setPending(null);

  const save = async (on: boolean) => {
    if (agents === null) return;
    setPending({ on, busy: true });
    const outcome = await writeToEnvironments(agents.writes(on), (environment) =>
      writeAgentSkill(environment, on, (disabledSkills) =>
        updateSettings({
          environmentId: environment.environmentId,
          input: { patch: { disabledSkills } },
        }),
      ),
    );
    const failure = environmentWriteFailure(outcome, m);
    setPending(failure === null ? { on, busy: false } : null);
    if (failure !== null) {
      toastManager.add({ type: "error", title: failure.title, description: failure.message });
    }
  };

  const unusable =
    agents !== null && (pending === null ? agents.offEverywhere : agents.turnsOff && !pending.on);
  return (
    <CommandRow
      row={row}
      note={pending === null ? agents?.note : null}
      control={
        <span className="grid grid-cols-2 items-center gap-5">
          {row.inMenu ? (
            <LabelledSwitch label={gt`In menu`}>
              <Switch
                checked={shown && inMenu && !unusable}
                disabled={!inMenu || unusable}
                onCheckedChange={(checked) => onShownChange(Boolean(checked))}
                aria-label={gt`Show ${{ command: row.label }} in slash menu`}
              />
            </LabelledSwitch>
          ) : (
            <span />
          )}
          {agents === null ? null : (
            <LabelledSwitch label={gt`Agents`}>
              <Switch
                checked={pending?.on ?? agents.value}
                mixed={pending === null && agents.mixed}
                disabled={agents.disabled}
                aria-busy={pending?.busy === true}
                onCheckedChange={(checked) => {
                  if (pending?.busy !== true) void save(Boolean(checked));
                }}
                aria-label={gt`Agents can use ${{ skill: row.label }}`}
              />
            </LabelledSwitch>
          )}
        </span>
      }
    />
  );
}

function SlashCommandSection({
  title,
  rows,
  overrides,
  menuHasRows = true,
  onShownChange,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<SlashCommandRow>;
  readonly overrides: Readonly<Record<string, boolean>>;
  readonly menuHasRows?: boolean;
  readonly onShownChange: (rows: ReadonlyArray<SlashCommandRow>, shown: boolean) => void;
}) {
  if (rows.length === 0) return null;
  // With a second switch in some rows, the first one needs its label and its place in all of them.
  const hasAgents = rows.some((row) => row.agents.length > 0);
  return (
    <SettingsSection title={title}>
      {rows.map((row) => {
        const props = {
          row,
          shown: isSlashMenuCommandShown(overrides, row.name),
          onShownChange: (shown: boolean) => onShownChange([row], shown),
        };
        return hasAgents || !menuHasRows ? (
          <SkillRow key={row.key} {...props} inMenu={menuHasRows} />
        ) : (
          <PlainCommandRow key={row.key} {...props} />
        );
      })}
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
  const skillRows = filterSlashCommandRows(rows.skills, shownQuery);
  const menuRows = [...ownRows, ...commandRows, ...(showSkills ? skillRows : [])].filter(
    (row) => row.inMenu,
  );
  const shownCount = menuRows.filter((row) => isSlashMenuCommandShown(overrides, row.name)).length;
  const filtering = shownQuery.trim().length > 0;

  const setShown = (changed: ReadonlyArray<SlashCommandRow>, shown: boolean) =>
    void updateClientSettings({
      slashMenuCommands: setSlashMenuCommandsShown(
        overrides,
        changed.map((row) => row.name),
        shown,
      ),
    });
  const section = { overrides, onShownChange: setShown };

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchableSetting("slash-commands")}
        description={
          <>
            {gt`Choose what the / menu lists. A command you turn off still works when you type its full name.`}
            <span className="mt-1 block">{m(AGENT_SKILLS_DESCRIPTION)}</span>
          </>
        }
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
            disabled={isPending || shownCount === menuRows.length}
            onClick={() => setShown(menuRows, true)}
          >
            {filtering ? gt`Turn on matches` : gt`Turn on all`}
          </Button>
          <Button
            variant="outline"
            disabled={isPending || shownCount === 0}
            onClick={() => setShown(menuRows, false)}
          >
            {filtering ? gt`Turn off matches` : gt`Turn off all`}
          </Button>
        </div>
        <ShowSkillsRow />
      </SettingsSection>

      <SlashCommandSection {...section} title="T3 Code" rows={ownRows} />
      <SlashCommandSection {...section} title={gt`Provider commands`} rows={commandRows} />
      <SlashCommandSection
        {...section}
        title={gt`Skills`}
        rows={skillRows}
        menuHasRows={showSkills}
      />

      {filtering && ownRows.length + commandRows.length + skillRows.length === 0 ? (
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
