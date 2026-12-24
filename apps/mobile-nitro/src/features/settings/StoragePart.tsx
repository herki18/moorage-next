import { useAtomValue } from "@effect/atom-react";
import { searchLines, storageLine } from "@t3tools/client-runtime/state/moorage-lines";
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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  StorageEntry,
  StorageOverview,
  StorageRemovePart,
} from "@t3tools/contracts/moorageStorage";
import type { ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { storageEnvironment } from "../../state/builds.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, Note, TextBlock, ToggleRow } from "./controls.tsx";
import {
  LineRows,
  LineSearch,
  NoMatches,
  ShowMore,
  useOpenLines,
  useThreadTitles,
} from "./PageLines.tsx";

const NO_ENTRIES: ReadonlyArray<StorageEntry> = [];

function report(result: Parameters<typeof storageFailureText>[0], title: string) {
  const description = storageFailureText(result, mNow);
  if (description !== null) alert(title, description);
  return description === null;
}

async function askAndRemove(
  environmentId: EnvironmentId,
  entry: StorageEntry,
  part: StorageRemovePart,
) {
  const title = mNow(STORAGE_COPY.notRemoved);
  const answer = await runAtomCommand(appAtomRegistry, storageEnvironment.ask, {
    environmentId,
    input: { id: entry.id, part },
  });
  if (answer._tag !== "Success") return report(answer, title);
  const question = askAboutStorage(entry, part, answer.value, mNow);
  const message = question.lines.join("\n\n");
  if (question.confirm === null) return alert(question.title, message);
  const isAgreed = await confirmAlert({
    title: question.title,
    message,
    confirmTitle: question.confirm,
    destructive: true,
  });
  if (!isAgreed) return;
  const removed = await runAtomCommand(appAtomRegistry, storageEnvironment.remove, {
    environmentId,
    input: { id: entry.id, part, proof: answer.value.proof },
  });
  report(removed, title);
}

function SettingsPart(props: {
  readonly environmentId: EnvironmentId;
  readonly overview: StorageOverview;
}) {
  const { environmentId, overview } = props;
  const m = useMessages();
  const settings = useAtomValue(environmentPresentations.presentationsAtom).get(environmentId)
    ?.serverConfig?.settings;
  const [draft, setDraft] = useState<string | null>(null);
  const [isChoosing, setIsChoosing] = useState(false);
  const [showsProjects, setShowsProjects] = useState(false);
  if (settings === undefined) return null;
  const saved = overview.isFolderChosen ? (overview.folder ?? "") : "";
  const problem = describeTemporaryProblem(overview, m);
  const change = (patch: typeof ClientServerSettingsPatch.Type) =>
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch },
    });
  const handleSave = async () => {
    const result = await runAtomCommand(appAtomRegistry, storageEnvironment.setFolder, {
      environmentId,
      input: { folder: draft ?? "" },
    });
    if (report(result, mNow(STORAGE_COPY.notSaved))) setDraft(null);
  };
  return (
    <>
      <GroupedSection
        title={m(STORAGE_COPY.folder)}
        footer={[
          m(STORAGE_COPY.folderHint),
          ...(overview.isFolderChosen ? [] : [m(STORAGE_COPY.folderDefault)]),
          ...(problem === null ? [] : [problem]),
        ].join("\n")}
      >
        <FieldRow
          key={saved}
          verbatim
          defaultValue={saved}
          placeholder={overview.folder ?? ""}
          onChange={setDraft}
        />
        {draft === null || draft.trim() === saved ? null : (
          <ActionRow icon="checkmark" title={m(msg("Save"))} onPress={() => void handleSave()} />
        )}
      </GroupedSection>
      {overview.temporary.clearsItself ? (
        <GroupedSection title={m(STORAGE_COPY.temporary)} footer={m(STORAGE_COPY.temporaryHint)}>
          {isChoosing ? (
            TEMPORARY_DAYS.map((days) => (
              <ChoiceRow
                key={String(days)}
                title={describeTemporaryDays(days, m)}
                selected={days === settings.temporaryFilesAfterDays}
                onPress={() => {
                  setIsChoosing(false);
                  change({ temporaryFilesAfterDays: days });
                }}
              />
            ))
          ) : (
            <ActionRow
              icon="chevron.down"
              title={describeTemporaryDays(settings.temporaryFilesAfterDays, m)}
              onPress={() => setIsChoosing(true)}
            />
          )}
        </GroupedSection>
      ) : null}
      <GroupedSection>
        {overview.rust === null ? null : (
          <ToggleRow
            title={m(STORAGE_COPY.rust)}
            description={m(STORAGE_COPY.rustHint)}
            value={settings.rustBuilds === "worktree"}
            onChange={(isOn) => change({ rustBuilds: isOn ? "worktree" : "computer" })}
          />
        )}
        {(overview.rust?.projects ?? []).length === 0 ? null : (
          <ActionRow
            icon="chevron.down"
            title={m(STORAGE_COPY.rustProjects)}
            onPress={() => setShowsProjects(!showsProjects)}
          />
        )}
        {(showsProjects ? (overview.rust?.projects ?? []) : []).map(({ id, name }) => (
          <ToggleRow
            key={id}
            title={name}
            value={resolveProjectSettings(settings, id).settings.rustBuilds === "worktree"}
            onChange={(isOn) =>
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
        <ToggleRow
          title={m(STORAGE_COPY.incremental)}
          description={m(STORAGE_COPY.incrementalHint)}
          value={settings.rustIncremental}
          onChange={(isOn) => change({ rustIncremental: isOn })}
        />
      </GroupedSection>
    </>
  );
}

/** Seconds, so that "measured" and "last used" go on while the page is open. */
function useNowSeconds() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now / 1000;
}

/** What agents left on the disks of a computer, and where new things go. */
export function StoragePart({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const view = useAtomValue(storageEnvironment.view(environmentId));
  const canChange = useAtomValue(storageEnvironment.remove.permissionAtom(environmentId));
  const [filter, setFilter] = useState<StorageFilter>("all");
  const [settingsChoice, setSettingsChoice] = useState<boolean | null>(null);
  const [shownCount, setShownCount] = useState(STORAGE_SHOWN);
  const [askingId, setAskingId] = useState<string | null>(null);
  const now = useNowSeconds();
  const [query, setQuery] = useState("");
  const open = useOpenLines();
  const entriesInView = view.state === "ok" ? view.entries : NO_ENTRIES;
  const byId = new Map(entriesInView.map((entry) => [entry.id, entry]));
  const allLines = filterStorage(entriesInView, filter).map((entry) => storageLine(entry, now, m));
  const titles = useThreadTitles(environmentId, allLines);
  if (view.state !== "ok") {
    return (
      <GroupedSection>
        <TextBlock
          lines={[m(view.state === "loading" ? STORAGE_COPY.searching : STORAGE_COPY[view.state])]}
        />
      </GroupedSection>
    );
  }
  const { overview } = view;
  const { meaning, sum } = describeStorageFilter(view.entries, filter, m);
  const lines = searchLines(allLines, query, titles);
  const shown = lines.slice(0, shownCount);
  const showsSettings = settingsChoice ?? overview.temporary.problem !== null;
  const handleAsk = async (entry: StorageEntry, part: StorageRemovePart) => {
    setAskingId(entry.id);
    await askAndRemove(environmentId, entry, part);
    setAskingId(null);
  };
  return (
    <>
      <GroupedSection title={m(STORAGE_COPY.disks)}>
        {overview.disks.map((disk) => (
          <TextBlock
            key={disk.id}
            {...(disk.path === undefined ? {} : { title: disk.path })}
            lines={[describeStorageDisk(disk, m), disk.isMain ? m(STORAGE_COPY.holdsFolder) : null]}
          />
        ))}
      </GroupedSection>
      {describeStorageAsides(overview, m).map((line) => (
        <Note key={line}>{line}</Note>
      ))}
      {canChange ? (
        <>
          <GroupedSection>
            <ActionRow
              icon={showsSettings ? "chevron.up" : "chevron.down"}
              title={m(STORAGE_COPY.settings)}
              onPress={() => setSettingsChoice(!showsSettings)}
            />
          </GroupedSection>
          {showsSettings ? (
            <SettingsPart environmentId={environmentId} overview={overview} />
          ) : null}
        </>
      ) : (
        <Note>{m(STORAGE_COPY.viewer)}</Note>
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
      <LineSearch
        label={m(msg("Find a folder, project or branch"))}
        value={query}
        onChange={setQuery}
      />
      <Note>{`${meaning}\n${overview.isSearching ? m(STORAGE_COPY.searching) : sum}`}</Note>
      {shown.length > 0 ? (
        <GroupedSection>
          <LineRows
            environmentId={environmentId}
            titles={titles}
            open={open}
            lines={shown}
            renderMore={(line) => {
              const entry = byId.get(line.key);
              if (entry === undefined) return null;
              const { path } = entry;
              const isBusy = askingId !== null || entry.now === "removing";
              return (
                <>
                  {path === undefined ? null : (
                    <ActionRow
                      icon="doc.on.doc"
                      title={m(msg("Copy path"))}
                      onPress={() => copyText(path)}
                    />
                  )}
                  {canChange && entry.canRemoveBuilds ? (
                    <ActionRow
                      icon="hammer"
                      title={m(msg("Remove builds…"))}
                      disabled={isBusy}
                      onPress={() => void handleAsk(entry, "builds")}
                    />
                  ) : null}
                  {canChange && entry.canRemove ? (
                    <ActionRow
                      icon="trash"
                      title={m(msg("Remove…"))}
                      destructive
                      disabled={isBusy}
                      onPress={() => void handleAsk(entry, "all")}
                    />
                  ) : null}
                </>
              );
            }}
          />
          <ShowMore
            count={lines.length - shown.length}
            onShow={() => setShownCount(shownCount + 2 * STORAGE_SHOWN)}
          />
        </GroupedSection>
      ) : query.trim() !== "" ? (
        <NoMatches query={query} />
      ) : overview.isSearching ? null : (
        <Note>{m(STORAGE_COPY.nothing)}</Note>
      )}
    </>
  );
}
