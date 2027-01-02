import { useAtomValue } from "@effect/atom-react";
import {
  isSlashMenuCommandShown,
  setSlashMenuCommandsShown,
} from "@t3tools/client-runtime/providerSkills";
import {
  AGENT_SKILLS_DESCRIPTION,
  AGENT_SKILLS_TITLE,
  type AgentSkillEnvironment,
  agentSkillSwitch,
  buildSlashCommandRows,
  filterSlashCommandRows,
  slashCommandRowSource,
  type SlashCommandRow,
  writeAgentSkill,
} from "@t3tools/client-runtime/slashCommandSettings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { Fragment, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { slashCommandCatalogAtom } from "../../state/slashCommandCatalog.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { Note, SETTINGS_SECTION_GAP, SettingsPage, ToggleRow } from "./controls.tsx";
import { ScopedSettingSwitch } from "./ScopedSettingSwitch.tsx";

function setShown(rows: ReadonlyArray<SlashCommandRow>, shown: boolean) {
  void savePreferences({
    slashMenuCommands: setSlashMenuCommandsShown(
      readPreferences().slashMenuCommands,
      rows.map((row) => row.name),
      shown,
    ),
  });
}

const setAgentSkill = (environment: AgentSkillEnvironment, on: boolean) =>
  writeAgentSkill(environment, on, (disabledSkills) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId: environment.environmentId, input: { patch: { disabledSkills } } },
      { reportFailure: false },
    ),
  );

/** A row of a section's card, cut at the card's rounded ends. */
function SlashCommandSwitch(props: {
  readonly row: SlashCommandRow;
  readonly shown: boolean;
  readonly first: boolean;
  readonly last: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row, shown, first, last } = props;
  const source = slashCommandRowSource(row);
  const label = m(msg`Show ${{ command: row.label }} in slash menu`);
  const agents = agentSkillSwitch(row, m);
  // Without an agent that can use it, no menu has it to list.
  const unusable = agents?.offEverywhere === true;
  return (
    <View layout={{ paddingBottom: last ? SETTINGS_SECTION_GAP : 0 }}>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: first || last ? (Platform.OS === "android" ? 28 : 24) : 0,
          maskedCorners: [
            ...(first ? (["topLeft", "topRight"] as const) : []),
            ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
          ],
        }}
      >
        {row.inMenu ? (
          <ToggleRow
            title={row.label}
            {...(row.description ? { description: row.description, descriptionLines: 2 } : {})}
            {...(source ? { source } : {})}
            accessibilityTitle={label}
            value={shown && !unusable}
            disabled={unusable}
            onChange={(next) => setShown([row], next)}
          />
        ) : (
          <GroupedRow title={row.label} subtitle={row.description ?? source} />
        )}
        {agents === null ? null : (
          <ScopedSettingSwitch
            title={m(AGENT_SKILLS_TITLE)}
            accessibilityTitle={m(msg`Agents can use ${{ skill: row.label }}`)}
            {...(agents.note === null ? {} : { description: agents.note })}
            targets={row.agents}
            write={setAgentSkill}
          />
        )}
      </View>
    </View>
  );
}

export function SlashCommandsScreen() {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const overrides = useAtomValue(preferencesAtom, (preferences) => preferences.slashMenuCommands);
  const catalog = useAtomValue(slashCommandCatalogAtom);
  const { isPending } = catalog;
  const [query, setQuery] = useState("");

  const rows = buildSlashCommandRows(catalog, overrides, m);
  const sections = [
    { key: "own", title: "T3 Code", rows: filterSlashCommandRows(rows.own, query) },
    {
      key: "commands",
      title: m(msg("Provider commands")),
      rows: filterSlashCommandRows(rows.commands, query),
    },
    { key: "skills", title: m(msg("Skills")), rows: filterSlashCommandRows(rows.skills, query) },
  ].filter((section) => section.rows.length > 0);
  const matchingRows = sections.flatMap((section) => section.rows).filter((row) => row.inMenu);
  const shownCount = matchingRows.filter((row) =>
    isSlashMenuCommandShown(overrides, row.name),
  ).length;
  const filtering = query.trim() !== "";

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        search={{
          placeholder: m(msg("Search slash commands")),
          onChange: setQuery,
          debounceMs: 120,
        }}
      />
      <SettingsPage lazy gap={0}>
        <View key="actions" layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
          <GroupedSection
            footer={[
              m(
                msg(
                  "Choose what the / menu lists. A command you turn off still works when you type its full name.",
                ),
              ),
              m(AGENT_SKILLS_DESCRIPTION),
            ].join("\n\n")}
          >
            <GroupedRow
              title={filtering ? m(msg("Turn on matches")) : m(msg("Turn on all"))}
              tint={theme.primaryText}
              disabled={isPending || shownCount === matchingRows.length}
              onPress={() => setShown(matchingRows, true)}
            />
            <GroupedRow
              title={filtering ? m(msg("Turn off matches")) : m(msg("Turn off all"))}
              tint={theme.primaryText}
              disabled={isPending || shownCount === 0}
              onPress={() => setShown(matchingRows, false)}
            />
            {Object.keys(overrides).length > 0 ? (
              <GroupedRow
                title={m(msg("Reset to defaults"))}
                tint={theme.primaryText}
                onPress={() => void savePreferences({ slashMenuCommands: {} })}
              />
            ) : null}
          </GroupedSection>
        </View>
        {sections.map((section) => (
          <Fragment key={section.key}>
            <Text
              key="title"
              fontSize={size("footnote")}
              fontWeight="medium"
              color={theme.muted}
              layout={{
                paddingLeft: Platform.OS === "android" ? 16 : rem(0.5),
                paddingBottom: rem(0.5),
              }}
            >
              {section.title}
            </Text>
            {section.rows.map((row, index) => (
              <SlashCommandSwitch
                key={`row:${row.key}`}
                row={row}
                shown={isSlashMenuCommandShown(overrides, row.name)}
                first={index === 0}
                last={index === section.rows.length - 1}
              />
            ))}
          </Fragment>
        ))}
        {filtering && sections.length === 0 ? (
          <View key="empty" layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
            <Note>{m(msg("No slash commands match your search."))}</Note>
          </View>
        ) : null}
        {isPending ? (
          <Note key="loading">{m(msg("Loading…"))}</Note>
        ) : !filtering && rows.commands.length === 0 && rows.skills.length === 0 ? (
          <Note key="no-providers">
            {m(
              msg(
                "Provider commands and skills appear here once an enabled provider reports them.",
              ),
            )}
          </Note>
        ) : null}
      </SettingsPage>
    </View>
  );
}
