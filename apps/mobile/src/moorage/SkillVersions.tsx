import {
  placesFixedToHead,
  skillActorLabel,
  skillReachText,
  skillTargetLabel,
} from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageSkillDetail,
  MoorageSkillFile,
  MoorageSkillRevisionSummary,
} from "@t3tools/contracts/moorageSkills";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../components/RelativeTime";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import * as Dialog from "../components/ui/Dialog";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { cn } from "../lib/cn";
import { useProducts } from "./products";
import { SkillFileDiffs, useSkillFileDiffs } from "./SkillFileDiffs";
import { SkillFileList } from "./SkillFiles";
import { restoreSkillVersion, useSkillVersion } from "./skillsServer";

function RestoreChanges({
  before,
  after,
}: {
  readonly before: ReadonlyArray<MoorageSkillFile>;
  readonly after: ReadonlyArray<MoorageSkillFile>;
}) {
  const { files, show } = useSkillFileDiffs(before, after);
  return <SkillFileDiffs files={files} show={show} />;
}

function OpenVersion({
  detail,
  rev,
  mayRestore,
}: {
  readonly detail: MoorageSkillDetail;
  readonly rev: number;
  readonly mayRestore: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { products } = useProducts();
  const { skill, headFiles } = detail;
  const current = rev === skill.headRev;
  const { data, error, refresh } = useSkillVersion(skill.name, current ? null : rev);
  const [view, setView] = useState<"files" | "changes">("files");
  const [restoring, setRestoring] = useState(false);
  const files = current ? headFiles : data?.files;

  if (files === undefined)
    return (
      <View className="items-start gap-2 border-t border-border-subtle px-4 py-3">
        {error === null ? (
          <AppActivityIndicator size="small" />
        ) : (
          <>
            <Text className="text-xs text-danger-foreground">{error}</Text>
            <Button label={gt`Try again`} size="compact" onPress={refresh} />
          </>
        )}
      </View>
    );

  const send = (movePinned: boolean) => {
    setRestoring(true);
    void restoreSkillVersion(detail, rev, movePinned).then((problem) => {
      setRestoring(false);
      if (problem !== null) Dialog.alert(gt`Not restored`, problem);
    });
  };
  const restore = () => {
    const title = gt`Restore version ${{ version: rev }}?`;
    const reach = skillReachText(skill, products, m, rev);
    const message = [
      gt`Its files become version ${{ next: skill.headRev + 1 }}. The versions in between stay.`,
      ...(reach === null ? [] : [reach]),
    ].join(" ");
    const fixed = placesFixedToHead(skill, rev).map((target) =>
      skillTargetLabel(target, products, m),
    );
    if (fixed.length === 0) {
      void Dialog.confirm({
        title,
        message,
        confirmText: gt`Restore`,
        onConfirm: () => send(false),
      });
      return;
    }
    const kept = gt`Set to always use version ${{ version: skill.headRev }}: ${{ places: fixed.join(", ") }}. Move them to the newest version too?`;
    Dialog.alert(title, `${message}\n\n${kept}`, [
      { text: gt`Cancel`, style: "cancel" },
      { text: gt`Restore, but leave them`, onPress: () => send(false) },
      { text: gt`Restore and move them`, isPreferred: true, onPress: () => send(true) },
    ]);
  };

  return (
    <View className="gap-3 border-t border-border-subtle bg-subtle px-4 py-3">
      {current ? null : (
        <SegmentedControl
          size="compact"
          role="tab"
          selected={view}
          onSelect={setView}
          options={[
            { value: "files", label: gt`Files` },
            { value: "changes", label: gt`What restoring changes` },
          ]}
        />
      )}
      {view === "files" || current ? (
        <SkillFileList files={files} />
      ) : (
        <RestoreChanges key={skill.headDigest} before={headFiles} after={files} />
      )}
      {!current && mayRestore ? (
        <Button
          size="compact"
          icon="arrow.uturn.backward"
          label={gt`Restore this version`}
          loading={restoring}
          onPress={restore}
        />
      ) : null}
    </View>
  );
}

function VersionRow({
  entry,
  current,
  onlyFor,
  open,
  onPress,
}: {
  readonly entry: MoorageSkillRevisionSummary;
  readonly current: boolean;
  /** The one Project that gets it during a trial. */
  readonly onlyFor: string | null;
  readonly open: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      className="gap-1 px-4 py-3 active:bg-row-hover"
    >
      <View className="flex-row items-center gap-2">
        <Text className="text-sm font-t3-semibold tabular-nums text-foreground">
          {gt`Version ${{ version: entry.rev }}`}
        </Text>
        {current || onlyFor !== null ? (
          <View className="shrink rounded-full bg-subtle-strong px-2 py-0.5">
            <Text className="text-2xs font-t3-semibold text-foreground-muted" numberOfLines={1}>
              {onlyFor === null
                ? gt({ context: "the version of a skill in use" })`Current`
                : gt`Only ${{ project: onlyFor }}`}
            </Text>
          </View>
        ) : null}
        {entry.hasScripts ? (
          <SymbolView name="terminal" size={12} tintColorClassName="accent-icon-muted" />
        ) : null}
        <View className="flex-1" />
        <Text className="text-2xs tabular-nums text-foreground-muted">
          <RelativeTime timestamp={new Date(entry.createdAt).toISOString()} />
        </Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </View>
      {entry.note === "" ? null : (
        <Text className="text-sm text-foreground" numberOfLines={open ? undefined : 2}>
          {entry.note}
        </Text>
      )}
      <Text className="text-xs text-foreground-muted">
        {[
          skillActorLabel(entry.actor, m),
          gt`${plural(
            { count: entry.fileCount },
            {
              one: part`${{ count: entry.fileCount }} file`,
              other: part`${{ count: entry.fileCount }} files`,
            },
          )}`,
          formatBytes(entry.totalBytes),
          ...(entry.reviewedBy === null || entry.reviewNote
            ? []
            : [gt`approved by ${{ person: skillActorLabel(entry.reviewedBy, m) }}`]),
        ].join(" · ")}
      </Text>
      {entry.reviewedBy !== null && entry.reviewNote ? (
        <Text className="text-xs text-foreground-muted" numberOfLines={open ? undefined : 2}>
          {gt`Approved by ${{ person: skillActorLabel(entry.reviewedBy, m) }}: “${{ words: entry.reviewNote }}”`}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function SkillVersions({
  detail,
  mayChange,
}: {
  readonly detail: MoorageSkillDetail;
  readonly mayChange: boolean;
}) {
  const m = useMessages();
  const { products } = useProducts();
  const { skill, revisions } = detail;
  const { headRev, trial } = skill;
  const [open, setOpen] = useState<number | null>(null);
  return (
    <View className="px-4 pt-4">
      <View className="overflow-hidden rounded-2xl border border-border bg-card">
        {revisions.map((entry, index) => (
          <View key={entry.rev} className={cn(index > 0 && "border-t border-border-subtle")}>
            <VersionRow
              entry={entry}
              current={entry.rev === (trial?.rev ?? headRev)}
              onlyFor={
                trial && entry.rev === headRev
                  ? skillTargetLabel({ kind: "project", slug: trial.project }, products, m)
                  : null
              }
              open={open === entry.rev}
              onPress={() => setOpen(open === entry.rev ? null : entry.rev)}
            />
            {open === entry.rev ? (
              <OpenVersion
                detail={detail}
                rev={entry.rev}
                mayRestore={mayChange && skill.retiredAt === null}
              />
            ) : null}
          </View>
        ))}
      </View>
    </View>
  );
}
