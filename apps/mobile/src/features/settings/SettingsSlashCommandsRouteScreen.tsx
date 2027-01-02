import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  isSlashMenuCommandShown,
  setSlashMenuCommandsShown,
} from "@t3tools/client-runtime/providerSkills";
import {
  AGENT_SKILLS_DESCRIPTION,
  AGENT_SKILLS_TITLE,
  agentSkillSwitch,
  buildSlashCommandRows,
  filterSlashCommandRows,
  slashCommandRowSource,
  type SlashCommandRow,
  writeAgentSkill,
} from "@t3tools/client-runtime/slashCommandSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useDeferredValue, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import {
  mobilePreferencesAtom,
  saveMobilePreferences,
  slashMenuCommandsAtom,
} from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { slashCommandCatalogAtom } from "../../state/slashCommandCatalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { ScopedSettingSwitch } from "./components/ScopedSettingSwitch";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

type ListItem =
  | { readonly type: "title"; readonly key: string; readonly title: string }
  | {
      readonly type: "command";
      readonly key: string;
      readonly row: SlashCommandRow;
      readonly first: boolean;
      readonly last: boolean;
    };

function sectionItems(title: string, rows: ReadonlyArray<SlashCommandRow>): ListItem[] {
  if (rows.length === 0) return [];
  return [
    { type: "title", key: `title:${title}`, title },
    ...rows.map((row, index) => ({
      type: "command" as const,
      key: `command:${row.key}`,
      row,
      first: index === 0,
      last: index === rows.length - 1,
    })),
  ];
}

function SlashCommandSwitchRow(props: {
  readonly item: Extract<ListItem, { readonly type: "command" }>;
  readonly shown: boolean;
  readonly disabled: boolean;
  readonly onShownChange: (shown: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const { row, first, last } = props.item;
  const source = slashCommandRowSource(row);
  const agents = agentSkillSwitch(row, m);
  // Without an agent that can use it, no menu has it to list.
  const unusable = agents?.offEverywhere === true;
  const disabled = props.disabled || unusable;
  return (
    <View
      className="overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: first ? LIST_SECTION_RADIUS : 0,
        borderTopRightRadius: first ? LIST_SECTION_RADIUS : 0,
        borderBottomLeftRadius: last ? LIST_SECTION_RADIUS : 0,
        borderBottomRightRadius: last ? LIST_SECTION_RADIUS : 0,
      }}
    >
      <ListRowLayout
        label={row.label}
        description={row.description}
        descriptionLines={2}
        disabled={row.inMenu && disabled}
        meta={
          source ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {source}
            </Text>
          ) : null
        }
        accessory={
          row.inMenu ? (
            <ThemedSwitch
              accessibilityLabel={gt`Show ${{ command: row.label }} in slash menu`}
              accessibilityHint={row.description}
              disabled={disabled}
              style={{ alignSelf: "center" }}
              value={props.shown && !unusable}
              onValueChange={props.onShownChange}
            />
          ) : null
        }
      />
      {agents === null ? null : (
        <ScopedSettingSwitch
          label={m(AGENT_SKILLS_TITLE)}
          accessibilityLabel={gt`Agents can use ${{ skill: row.label }}`}
          {...(agents.note === null ? {} : { description: agents.note })}
          targets={row.agents}
          write={(environment, on) =>
            writeAgentSkill(environment, on, (disabledSkills) =>
              updateSettings({
                environmentId: environment.environmentId,
                input: { patch: { disabledSkills } },
              }),
            )
          }
        />
      )}
    </View>
  );
}

export function SettingsSlashCommandsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const overrides = useAtomValue(slashMenuCommandsAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const catalog = useAtomValue(slashCommandCatalogAtom);
  const { isPending } = catalog;
  const rows = buildSlashCommandRows(catalog, overrides, m);
  const [query, setQuery] = useState("");
  const shownQuery = useDeferredValue(query);
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search slash commands`,
  };
  const searchInset = useSearchToolbarInset(search);

  const ownRows = filterSlashCommandRows(rows.own, shownQuery);
  const commandRows = filterSlashCommandRows(rows.commands, shownQuery);
  const skillRows = filterSlashCommandRows(rows.skills, shownQuery);
  const matchingRows = [...ownRows, ...commandRows, ...skillRows].filter((row) => row.inMenu);
  const shownCount = matchingRows.filter((row) =>
    isSlashMenuCommandShown(overrides, row.name),
  ).length;
  const filtering = shownQuery.trim().length > 0;
  const bulkDisabled = isPending || !preferencesReady;

  const setShown = (changed: ReadonlyArray<SlashCommandRow>, shown: boolean) =>
    void savePreferences({
      transform: (current) => ({
        slashMenuCommands: setSlashMenuCommandsShown(
          current.slashMenuCommands ?? {},
          changed.map((row) => row.name),
          shown,
        ),
      }),
    });

  return (
    <SettingsScreen title={gt`Slash commands`} search={search}>
      <LegendList
        renderScrollComponent={ScreenScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: 16,
          paddingBottom:
            searchInset + (Platform.OS === "ios" ? 18 : Math.max(insets.bottom, 18) + 18),
        }}
        data={[
          ...sectionItems("T3 Code", ownRows),
          ...sectionItems(gt`Provider commands`, commandRows),
          ...sectionItems(gt`Skills`, skillRows),
        ]}
        extraData={{ overrides, preferencesReady }}
        estimatedItemSize={96}
        getItemType={(item) => item.type}
        keyExtractor={(item) => item.key}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        ListHeaderComponent={
          <View className="gap-3">
            <Text textRole="footnote" className="px-2 text-foreground-muted">
              {gt`Choose what the / menu lists. A command you turn off still works when you type its full name.`}
            </Text>
            <Text textRole="footnote" className="px-2 text-foreground-muted">
              {m(AGENT_SKILLS_DESCRIPTION)}
            </Text>
            <SettingsSection>
              <ListActionRow
                label={filtering ? gt`Turn on matches` : gt`Turn on all`}
                disabled={bulkDisabled || shownCount === matchingRows.length}
                onPress={() => setShown(matchingRows, true)}
              />
              <ListActionRow
                label={filtering ? gt`Turn off matches` : gt`Turn off all`}
                disabled={bulkDisabled || shownCount === 0}
                onPress={() => setShown(matchingRows, false)}
              />
              {Object.keys(overrides).length > 0 ? (
                <ListActionRow
                  label={gt`Reset to defaults`}
                  disabled={!preferencesReady}
                  onPress={() => void savePreferences({ slashMenuCommands: {} })}
                />
              ) : null}
            </SettingsSection>
          </View>
        }
        ListEmptyComponent={
          <Text className="px-6 py-12 text-center text-base text-foreground-muted">
            <T>No slash commands match your search.</T>
          </Text>
        }
        ListFooterComponent={
          isPending ? (
            <View className="flex-row items-center justify-center gap-2 pt-6">
              <AppActivityIndicator />
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Loading…</T>
              </Text>
            </View>
          ) : !filtering && rows.commands.length === 0 && rows.skills.length === 0 ? (
            <Text textRole="footnote" className="px-2 pt-6 text-foreground-muted">
              <T>Provider commands and skills appear here once an enabled provider reports them.</T>
            </Text>
          ) : null
        }
        renderItem={({ item }) =>
          item.type === "title" ? (
            <Text
              accessibilityRole="header"
              textRole="footnote"
              className="px-2 pb-2 pt-6 font-t3-medium text-foreground-muted"
            >
              {item.title}
            </Text>
          ) : (
            <SlashCommandSwitchRow
              item={item}
              shown={isSlashMenuCommandShown(overrides, item.row.name)}
              disabled={!preferencesReady}
              onShownChange={(shown) => setShown([item.row], shown)}
            />
          )
        }
      />
    </SettingsScreen>
  );
}
