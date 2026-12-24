import { diffSkillFiles, type SkillFileDiff } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import {
  type NativeReviewDiffRow,
  resolveNativeReviewDiffView,
} from "../features/diffs/nativeReviewDiffSurface";
import {
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
  type NativeReviewDiffData,
} from "../features/review/nativeReviewDiffAdapter";
import { useNativeReviewDiffBridge } from "../features/review/useNativeReviewDiffBridge";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useAppearanceCodeSurface } from "../features/settings/appearance/useAppearanceCodeSurface";
import { cn } from "../lib/cn";
import { resolveHighlightLanguage } from "../lib/highlightLanguage";
import { type SkillDiffLine as Line, skillDiffLines } from "./skillDiffLines";

const NO_IDS: ReadonlyArray<string> = [];
const NO_TARGETS = new Map<string, never>();
/** Each part is a drawing surface as tall as its lines, so a long file comes in several. */
const PART_LINES = 200;
/** More open at once is slow to draw, and more than a person reads without choosing. */
const OPEN_FILES = 6;

function diffData(path: string, lines: ReadonlyArray<Line>): NativeReviewDiffData {
  const rows = lines.flatMap(({ hunk, ...line }, index): ReadonlyArray<NativeReviewDiffRow> => {
    const row: NativeReviewDiffRow = {
      kind: "line",
      id: `${path}:${line.oldLineNumber ?? ""}:${line.newLineNumber ?? ""}`,
      fileId: path,
      ...line,
    };
    const startsHunk = index > 0 && lines[index - 1]!.hunk !== hunk;
    return startsHunk
      ? [{ kind: "hunk", id: `${path}:hunk:${hunk}`, fileId: path, text: "…" }, row]
      : [row];
  });
  const additions = lines.filter(({ change }) => change === "add").length;
  const deletions = lines.filter(({ change }) => change === "delete").length;
  return {
    rows,
    files: [{ id: path, path, language: resolveHighlightLanguage({ path }), additions, deletions }],
    commentTargetsByRowId: NO_TARGETS,
    rowIdByCommentLineId: NO_TARGETS,
    additions,
    deletions,
  };
}

function PlainLines({ lines }: { readonly lines: ReadonlyArray<Line> }) {
  return (
    <Text selectable className="p-3 font-mono text-xs leading-5 text-foreground">
      {lines
        .map(({ change, content }) => {
          const sign = change === "add" ? "+" : change === "delete" ? "-" : " ";
          return `${sign} ${content}`;
        })
        .join("\n")}
    </Text>
  );
}

function DiffPart({
  path,
  lines,
  part: index,
}: {
  readonly path: string;
  readonly lines: ReadonlyArray<Line>;
  readonly part: number;
}) {
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { themeAppearance } = useAppearancePreferences();
  const [data] = useState(() => diffData(path, lines));
  const bridge = useNativeReviewDiffBridge({
    threadKey: null,
    sectionId: `skill:${path}:${index}`,
    diff: lines.map(({ change, content }) => `${change} ${content}`).join("\n"),
    data,
    collapsedFileIds: NO_IDS,
    viewedFileIds: NO_IDS,
    selectedRowIds: NO_IDS,
    canHighlight: true,
  });
  const [height, setHeight] = useState(data.rows.length * nativeReviewDiffStyle.rowHeight);
  const [NativeDiff] = useState(() => resolveNativeReviewDiffView());
  if (NativeDiff === null) return <PlainLines lines={lines} />;
  return (
    <View style={{ height }}>
      <NativeDiff
        scrollEnabled={false}
        bounces={false}
        appearanceScheme={themeAppearance}
        rowHeight={nativeReviewDiffStyle.rowHeight}
        contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
        style={{ flex: 1 }}
        rowsJson={bridge.rowsJson}
        themeJson={bridge.themeJson}
        // Always wrapped: text after many spaces must not hide off to the right.
        styleJson={JSON.stringify({ ...nativeReviewDiffStyle, wordWrap: true })}
        tokensPatchJson={bridge.tokensPatchJson}
        tokensResetKey={bridge.tokensResetKey}
        onDebug={(event) => {
          bridge.onDebug(event);
          const { message, contentHeight } = event.nativeEvent;
          if (message === "metrics" && typeof contentHeight === "number") setHeight(contentHeight);
        }}
      />
    </View>
  );
}

function FileLines({ diff }: { readonly diff: SkillFileDiff }) {
  const gt = useGT();
  const [lines] = useState(() => skillDiffLines(diff));
  const [parts, setParts] = useState(1);
  if (lines.length === 0)
    return (
      <Text className="px-3 py-2.5 text-xs text-foreground-muted">
        {diff.kind === "changed" ? gt`The text is the same.` : gt`The file is empty.`}
      </Text>
    );
  const left = lines.length - parts * PART_LINES;
  return (
    <View>
      {Array.from({ length: parts }, (_, index) => (
        <DiffPart
          key={index}
          path={diff.path}
          part={index}
          lines={lines.slice(index * PART_LINES, (index + 1) * PART_LINES)}
        />
      ))}
      {left > 0 ? (
        <View className="items-center border-t border-border-subtle py-2">
          <Button
            size="compact"
            tone="text"
            label={gt`${plural(
              { count: left },
              {
                one: part`Show ${{ count: left }} more line`,
                other: part`Show ${{ count: left }} more lines`,
              },
            )}`}
            onPress={() => setParts(parts + 1)}
          />
        </View>
      ) : null}
    </View>
  );
}

function FileDiffRow({
  diff,
  startsOpen,
}: {
  readonly diff: SkillFileDiff;
  readonly startsOpen: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(startsOpen);
  const kind =
    diff.kind === "added"
      ? gt({ context: "file change status" })`Added`
      : diff.kind === "removed"
        ? gt({ context: "file change status" })`Removed`
        : gt({ context: "file change status" })`Changed`;
  return (
    <View className="overflow-hidden rounded-xl border border-border-subtle bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="min-h-11 flex-row items-center gap-2 bg-subtle px-3 py-2 active:opacity-70"
      >
        <View className="min-w-0 flex-1 gap-1">
          <Text className="font-mono text-xs text-foreground">{diff.path}</Text>
          {diff.executable === null ? null : (
            <View className="flex-row items-center gap-1">
              <SymbolView
                name="terminal"
                size={12}
                tintColorClassName={
                  diff.executable === "added" ? "accent-danger-foreground" : "accent-icon-muted"
                }
              />
              <Text
                className={cn(
                  "text-xs font-t3-semibold",
                  diff.executable === "added" ? "text-danger-foreground" : "text-foreground-muted",
                )}
              >
                {diff.executable === "added" ? gt`Becomes executable` : gt`No longer executable`}
              </Text>
            </View>
          )}
        </View>
        <Text
          className={cn(
            "text-2xs font-t3-semibold",
            diff.kind === "removed" ? "text-danger-foreground" : "text-primary-text",
          )}
        >
          {kind}
        </Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={11}
          tintColorClassName="accent-icon-muted"
        />
      </Pressable>
      {open ? <FileLines diff={diff} /> : null}
    </View>
  );
}

/** What differs between two versions of a skill, line by line. Give it a `key` per pair. */
export function SkillFileDiffs({
  before,
  after,
}: {
  readonly before: ReadonlyArray<MoorageSkillFile>;
  readonly after: ReadonlyArray<MoorageSkillFile>;
}) {
  const gt = useGT();
  const diffs = diffSkillFiles(before, after);
  if (diffs.length === 0)
    return <Text className="text-xs text-foreground-muted">{gt`Nothing is different.`}</Text>;
  return (
    <View className="gap-2">
      <Text className="text-xs font-t3-medium text-foreground-muted">
        {gt`${plural(
          { count: diffs.length },
          {
            one: part`${{ count: diffs.length }} changed file`,
            other: part`${{ count: diffs.length }} changed files`,
          },
        )}`}
      </Text>
      {diffs.map((diff, index) => (
        <FileDiffRow key={diff.path} diff={diff} startsOpen={index < OPEN_FILES} />
      ))}
    </View>
  );
}
