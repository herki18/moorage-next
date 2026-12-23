import { useAtomValue } from "@effect/atom-react";
import { formatBuildBytes } from "@t3tools/client-runtime/state/builds";
import {
  askAboutStorage,
  canRemoveBuilds,
  describeStorageDisk,
  describeStorageEntry,
  describeStorageProgress,
  describeStorageSize,
  describeTemporaryDays,
  describeStorageAsides,
  describeTemporaryProblem,
  filterStorage,
  STORAGE_COPY,
  STORAGE_FILTERS,
  STORAGE_SHOWN,
  storageFailureText,
  type StorageFilter,
  storageMarks,
  storageTotal,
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
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { alert, confirm } from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { storageEnvironment } from "../../state/builds";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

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

function EntryRow(props: {
  readonly entry: StorageEntry;
  readonly now: number;
  readonly isAsking: boolean;
  readonly onAsk: ((entry: StorageEntry, part: StorageRemovePart) => void) | null;
}) {
  const { entry, onAsk } = props;
  const gt = useGT();
  const m = useMessages();
  const { title, details } = describeStorageEntry(entry, m);
  const isBusy = props.isAsking || entry.now === "removing";
  return (
    <View className="gap-1 px-4 py-3">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={2}>
          {title}
        </Text>
        <Text className="text-base tabular-nums text-foreground">
          {describeStorageSize(entry, m)}
        </Text>
      </View>
      <Text className="text-xs text-foreground-muted">{details}</Text>
      {entry.path === undefined ? null : (
        <Text className="text-xs text-foreground-muted">{entry.path}</Text>
      )}
      <View className="flex-row flex-wrap gap-x-3 gap-y-0.5">
        {storageMarks(entry, props.now, m).map(({ text, isWarning }) => (
          <Text
            key={text}
            className={cn(
              "text-xs tabular-nums",
              isWarning ? "text-warning-foreground" : "text-foreground-muted",
            )}
          >
            {text}
          </Text>
        ))}
      </View>
      {onAsk === null || !(canRemoveBuilds(entry) || entry.canRemove) ? null : (
        <View className="flex-row flex-wrap justify-end gap-2 pt-1">
          {canRemoveBuilds(entry) ? (
            <Button
              size="compact"
              label={gt`Remove builds…`}
              accessibilityLabel={gt`Remove the builds in ${{ name: title }}`}
              disabled={isBusy}
              onPress={() => onAsk(entry, "builds")}
            />
          ) : null}
          {entry.canRemove ? (
            <Button
              size="compact"
              tone="danger"
              label={gt`Remove…`}
              accessibilityLabel={gt`Remove ${{ name: title }}`}
              disabled={isBusy}
              onPress={() => onAsk(entry, "all")}
            />
          ) : null}
        </View>
      )}
    </View>
  );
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
  const [now] = useState(() => Date.now() / 1000);
  if (view.state !== "ok") {
    return (
      <Text className="py-12 text-center text-sm text-foreground-muted">
        {m(view.state === "loading" ? STORAGE_COPY.searching : STORAGE_COPY[view.state])}
      </Text>
    );
  }
  const { overview } = view;
  const entries = filterStorage(view.entries, filter);
  const progress = describeStorageProgress(view.entries, filter, m);
  const together = gt`Together ${{ size: formatBuildBytes(storageTotal(entries)) }}`;
  const shown = entries.slice(0, shownCount);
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
      <SettingsSection title={gt`Room on the disks`}>
        {overview.disks.map((disk) => (
          <View key={disk.id} className="gap-1 px-4 py-3">
            {disk.path === undefined ? null : (
              <Text className="text-sm text-foreground">{disk.path}</Text>
            )}
            <Text className="text-xs tabular-nums text-foreground-muted">
              {describeStorageDisk(disk, m)}
            </Text>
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
        options={STORAGE_FILTERS.map(({ value, label }) => ({ value, label: m(label) }))}
        selected={filter}
        onSelect={setFilter}
      />
      <SettingsSection
        footer={
          overview.isSearching
            ? m(STORAGE_COPY.searching)
            : [progress, together].filter((part) => part !== null).join(" · ")
        }
      >
        {shown.length === 0 && progress === null ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">{m(STORAGE_COPY.nothing)}</Text>
        ) : null}
        {shown.map((entry) => (
          <EntryRow
            key={entry.id}
            entry={entry}
            now={now}
            isAsking={isAsking}
            onAsk={canChange ? (one, part) => void handleAsk(one, part) : null}
          />
        ))}
        {entries.length > shown.length ? (
          <ListActionRow
            label={gt`Show more`}
            onPress={() => setShownCount(shownCount + STORAGE_SHOWN)}
          />
        ) : null}
      </SettingsSection>
    </>
  );
}
