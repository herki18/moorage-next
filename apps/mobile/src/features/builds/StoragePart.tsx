import { useAtomValue } from "@effect/atom-react";
import { isDiskFull, searchLines, storageLine } from "@t3tools/client-runtime/state/moorage-lines";
import {
  askAboutStorage,
  describeStorageDisk,
  describeStorageFilter,
  describeTemporaryDays,
  describeStorageAsides,
  describeTemporaryProblem,
  filterStorage,
  STORAGE_COPY,
  STORAGE_FILTERS,
  STORAGE_SHOWN,
  storageFailureText,
  type StorageFilter,
  TEMPORARY_DAYS,
} from "@t3tools/client-runtime/state/moorage-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  StorageEntry,
  StorageOverview,
  StorageRemovePart,
} from "@t3tools/contracts/moorageStorage";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { alert, confirm } from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { storageEnvironment } from "../../state/builds";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import {
  LineRows,
  LineSearch,
  NoMatches,
  ShowMore,
  useOpenLines,
  useThreadTitles,
} from "./PageLines";

const NO_ENTRIES: ReadonlyArray<StorageEntry> = [];

interface Notice {
  readonly message: string;
  readonly description: string;
}

function SettingsPart(props: {
  readonly environmentId: EnvironmentId;
  readonly overview: StorageOverview;
  readonly onError: (notice: Notice) => void;
}) {
  const { environmentId, overview } = props;
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(environmentPresentations.presentationsAtom).get(environmentId)
    ?.serverConfig?.settings;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const setFolder = useAtomCommand(storageEnvironment.setFolder);
  const [draft, setDraft] = useState<string | null>(null);
  const [isChoosing, setIsChoosing] = useState(false);
  const [showsProjects, setShowsProjects] = useState(false);
  if (settings === undefined) return null;
  const saved = overview.isFolderChosen ? (overview.folder ?? "") : "";
  const problem = describeTemporaryProblem(overview, m);
  const change = (patch: Parameters<typeof updateSettings>[0]["input"]["patch"]) =>
    void updateSettings({ environmentId, input: { patch } });
  const handleSave = async () => {
    const result = await setFolder({ environmentId, input: { folder: draft ?? "" } });
    const description = storageFailureText(result, m);
    if (description === null) setDraft(null);
    else props.onError({ message: m(STORAGE_COPY.notSaved), description });
  };
  return (
    <>
      <SettingsSection
        title={m(STORAGE_COPY.folder)}
        footer={[
          m(STORAGE_COPY.folderHint),
          ...(overview.isFolderChosen ? [] : [m(STORAGE_COPY.folderDefault)]),
          ...(problem === null ? [] : [problem]),
        ].join("\n")}
      >
        <ListInputRow
          accessibilityLabel={m(STORAGE_COPY.folder)}
          keyboard="verbatim"
          placeholder={overview.folder ?? ""}
          value={draft ?? saved}
          onChangeText={setDraft}
        />
        {draft === null || draft.trim() === saved ? null : (
          <ListActionRow label={gt`Save`} onPress={() => void handleSave()} />
        )}
      </SettingsSection>
      {overview.temporary.clearsItself ? (
        <SettingsSection footer={m(STORAGE_COPY.temporaryHint)}>
          <ListActionRow
            label={m(STORAGE_COPY.temporary)}
            detail={describeTemporaryDays(settings.temporaryFilesAfterDays, m)}
            onPress={() => setIsChoosing(!isChoosing)}
          />
          {isChoosing
            ? TEMPORARY_DAYS.map((days) => (
                <ListChoiceRow
                  key={String(days)}
                  label={describeTemporaryDays(days, m)}
                  selected={days === settings.temporaryFilesAfterDays}
                  onPress={() => {
                    setIsChoosing(false);
                    change({ temporaryFilesAfterDays: days });
                  }}
                />
              ))
            : null}
        </SettingsSection>
      ) : null}
      <SettingsSection>
        {overview.rust === null ? null : (
          <>
            <SettingsSwitchRow
              label={m(STORAGE_COPY.rust)}
              subtitle={m(STORAGE_COPY.rustHint)}
              value={settings.rustBuilds === "worktree"}
              onValueChange={(isOn) => change({ rustBuilds: isOn ? "worktree" : "computer" })}
            />
            {overview.rust.projects.length === 0 ? null : (
              <ListActionRow
                label={m(STORAGE_COPY.rustProjects)}
                onPress={() => setShowsProjects(!showsProjects)}
              />
            )}
            {(showsProjects ? overview.rust.projects : []).map(({ id, name }) => (
              <SettingsSwitchRow
                key={id}
                label={name}
                value={resolveProjectSettings(settings, id).settings.rustBuilds === "worktree"}
                onValueChange={(isOn) =>
                  change({
                    projectSettingsOverrides: {
                      [id]: {
                        ...settings.projectSettingsOverrides[id],
                        rustBuilds: isOn ? "worktree" : "computer",
                      },
                    },
                  })
                }
              />
            ))}
          </>
        )}
        <SettingsSwitchRow
          label={m(STORAGE_COPY.incremental)}
          subtitle={m(STORAGE_COPY.incrementalHint)}
          value={settings.rustIncremental}
          onValueChange={(isOn) => change({ rustIncremental: isOn })}
        />
      </SettingsSection>
    </>
  );
}

/** Seconds, so that "measured" and "last used" go on while the page is open. */
function useNowSeconds() {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer moves the shown times on
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now / 1000;
}

/** What agents left on the disks of a computer, and where new things go. */
export function StoragePart(props: {
  readonly environmentId: EnvironmentId;
  readonly onError: (notice: Notice) => void;
}) {
  const { environmentId, onError } = props;
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(storageEnvironment.view(environmentId));
  const canChange = useAtomValue(storageEnvironment.remove.permissionAtom(environmentId));
  const ask = useAtomCommand(storageEnvironment.ask);
  const remove = useAtomCommand(storageEnvironment.remove);
  const [filter, setFilter] = useState<StorageFilter>("all");
  const [settingsChoice, setSettingsChoice] = useState<boolean | null>(null);
  const [shownCount, setShownCount] = useState(STORAGE_SHOWN);
  const [isAsking, setIsAsking] = useState(false);
  const now = useNowSeconds();
  const [query, setQuery] = useState("");
  const open = useOpenLines();
  const entriesInView = view.state === "ok" ? view.entries : NO_ENTRIES;
  const byId = new Map(entriesInView.map((entry) => [entry.id, entry]));
  const allLines = filterStorage(entriesInView, filter).map((entry) => storageLine(entry, now, m));
  const titles = useThreadTitles(environmentId, allLines);
  if (view.state !== "ok") {
    return (
      <Text className="py-12 text-center text-sm text-foreground-muted">
        {m(view.state === "loading" ? STORAGE_COPY.searching : STORAGE_COPY[view.state])}
      </Text>
    );
  }
  const { overview } = view;
  const { meaning, sum } = describeStorageFilter(view.entries, filter, m);
  const lines = searchLines(allLines, query, titles);
  const shown = lines.slice(0, shownCount);
  const showsSettings = settingsChoice ?? overview.temporary.problem !== null;
  const report = (result: Parameters<typeof storageFailureText>[0]) => {
    const description = storageFailureText(result, m);
    if (description !== null) onError({ message: m(STORAGE_COPY.notRemoved), description });
  };
  const handleAsk = async (entry: StorageEntry, part: StorageRemovePart) => {
    setIsAsking(true);
    const result = await ask({ environmentId, input: { id: entry.id, part } });
    setIsAsking(false);
    if (result._tag !== "Success") return report(result);
    const { proof } = result.value;
    const { title, lines, confirm: confirmText } = askAboutStorage(entry, part, result.value, m);
    const message = lines.join("\n\n");
    if (confirmText === null) return alert(title, message);
    void confirm({
      title,
      message,
      confirmText,
      destructive: true,
      onConfirm: () =>
        void remove({ environmentId, input: { id: entry.id, part, proof } }).then(report),
    });
  };
  return (
    <>
      <SettingsSection title={m(STORAGE_COPY.disks)}>
        {overview.disks.map((disk) => (
          <View key={disk.id} className="gap-1 px-4 py-3">
            {disk.path === undefined ? null : (
              <Text className="text-sm text-foreground">{disk.path}</Text>
            )}
            <View className="h-2 w-full overflow-hidden rounded-full bg-subtle-strong">
              <View
                className={cn("h-full", isDiskFull(disk) ? "bg-warning-foreground" : "bg-primary")}
                style={{ width: `${Number((100 * (1 - disk.free / disk.total)).toFixed(1))}%` }}
              />
            </View>
            <Text className="text-xs tabular-nums text-foreground-muted">
              {describeStorageDisk(disk, m)}
            </Text>
            {disk.isMain ? (
              <Text className="text-xs text-foreground-muted">{m(STORAGE_COPY.holdsFolder)}</Text>
            ) : null}
          </View>
        ))}
      </SettingsSection>
      {describeStorageAsides(overview, m).map((line) => (
        <Text key={line} className="px-2 text-sm text-warning-foreground">
          {line}
        </Text>
      ))}
      {canChange ? (
        <>
          <SettingsSection>
            <ListActionRow
              label={m(STORAGE_COPY.settings)}
              onPress={() => setSettingsChoice(!showsSettings)}
            />
          </SettingsSection>
          {showsSettings ? (
            <SettingsPart environmentId={environmentId} overview={overview} onError={onError} />
          ) : null}
        </>
      ) : (
        <Text className="px-2 text-sm text-foreground-muted">{m(STORAGE_COPY.viewer)}</Text>
      )}
      <SegmentedControl
        options={STORAGE_FILTERS.map(({ value, label }) => ({
          value,
          label: `${m(label)} ${filterStorage(view.entries, value).length}`,
        }))}
        selected={filter}
        onSelect={(value) => {
          setFilter(value);
          setShownCount(STORAGE_SHOWN);
        }}
      />
      <LineSearch label={gt`Find a folder, project or branch`} value={query} onChange={setQuery} />
      <Text className="px-2 text-xs tabular-nums text-foreground-muted">
        {`${meaning}\n${overview.isSearching ? m(STORAGE_COPY.searching) : sum}`}
      </Text>
      {shown.length === 0 && query.trim() !== "" ? (
        <NoMatches query={query} />
      ) : (
        <SettingsSection>
          {shown.length === 0 && !overview.isSearching ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              {m(STORAGE_COPY.nothing)}
            </Text>
          ) : null}
          <LineRows
            environmentId={environmentId}
            titles={titles}
            open={open}
            lines={shown}
            renderMore={(line, title) => {
              const entry = byId.get(line.key);
              if (entry === undefined) return null;
              const { path } = entry;
              const isBusy = isAsking || entry.now === "removing";
              return (
                <View className="flex-row flex-wrap gap-2 pt-1">
                  {path === undefined ? null : (
                    <Button
                      size="compact"
                      icon="doc.on.doc"
                      label={gt`Copy path`}
                      onPress={() => copyTextWithHaptic(path, { target: "path" })}
                    />
                  )}
                  {canChange && entry.canRemoveBuilds ? (
                    <Button
                      size="compact"
                      label={gt`Remove builds…`}
                      accessibilityLabel={gt`Remove the builds in ${{ name: title }}`}
                      disabled={isBusy}
                      onPress={() => void handleAsk(entry, "builds")}
                    />
                  ) : null}
                  {canChange && entry.canRemove ? (
                    <Button
                      size="compact"
                      tone="danger"
                      label={gt`Remove…`}
                      accessibilityLabel={gt`Remove ${{ name: title }}`}
                      disabled={isBusy}
                      onPress={() => void handleAsk(entry, "all")}
                    />
                  ) : null}
                </View>
              );
            }}
          />
          <ShowMore
            count={lines.length - shown.length}
            onShow={() => setShownCount(shownCount + 2 * STORAGE_SHOWN)}
          />
        </SettingsSection>
      )}
    </>
  );
}
