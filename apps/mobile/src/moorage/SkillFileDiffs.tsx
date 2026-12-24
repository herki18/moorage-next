import { diffSkillFiles, type SkillFileDiff } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillBinary, MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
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
import { SkillBinaryFile } from "./SkillBinaryFile";
import { type SkillDiffLine as Line, skillDiffLines } from "./skillDiffLines";
import { FILES_AT_ONCE, ShowMoreFiles, ShowMoreLines } from "./SkillShowMore";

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

function FileLines({
  diff,
  parts,
  onMore,
}: {
  readonly diff: SkillFileDiff;
  readonly parts: number;
  readonly onMore: () => void;
}) {
  const gt = useGT();
  const lines = skillDiffLines(diff);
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
      <ShowMoreLines left={left} onPress={onMore} />
    </View>
  );
}

/** A file that is not text, on one side or on both: what it was and what it becomes. */
function BinarySides({
  diff: { path, before, after },
  binary,
}: {
  readonly diff: SkillFileDiff;
  readonly binary: NonNullable<SkillFileDiff["binary"]>;
}) {
  const gt = useGT();
  if (binary.before?.digest === binary.after?.digest)
    return (
      <View className="p-3">
        <Text className="text-xs text-foreground-muted">{gt`The content is the same.`}</Text>
      </View>
    );
  const compared = before !== null && after !== null;
  const side = (content: MoorageSkillBinary | null, text: string | null, name: string) =>
    content !== null ? (
      <SkillBinaryFile path={path} binary={content} {...(compared ? { side: name } : {})} />
    ) : text !== null ? (
      <Text className="text-xs text-foreground-muted">
        {[name, gt`Text`, formatBytes(new TextEncoder().encode(text).byteLength)].join(" · ")}
      </Text>
    ) : null;
  return (
    <View className="gap-3 p-3">
      {side(binary.before, before, gt({ context: "a file, before the change" })`Before`)}
      {side(binary.after, after, gt({ context: "a file, after the change" })`After`)}
    </View>
  );
}

function FileDiffRow({
  diff,
  shown: { open, parts },
  onChange,
}: {
  readonly diff: SkillFileDiff;
  readonly shown: ShownFile;
  readonly onChange: (next: ShownFile) => void;
}) {
  const gt = useGT();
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
        onPress={() => onChange({ open: !open, parts: Math.max(parts, 1) })}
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
      {open && diff.binary !== undefined ? <BinarySides diff={diff} binary={diff.binary} /> : null}
      {open && (diff.binary === undefined || skillDiffLines(diff).length > 0) ? (
        <FileLines diff={diff} parts={parts} onMore={() => onChange({ open, parts: parts + 1 })} />
      ) : null}
    </View>
  );
}

interface ShownFile {
  readonly open: boolean;
  /** How far it was shown; stays when the file is closed again. */
  readonly parts: number;
}

const NO_FILES: ReadonlyArray<MoorageSkillFile> = [];

/** What differs between two versions of a skill, and how much of it a person had on screen. */
export function useSkillFileDiffs(
  before: ReadonlyArray<MoorageSkillFile> = NO_FILES,
  after: ReadonlyArray<MoorageSkillFile> = NO_FILES,
) {
  const [changed, setChanged] = useState<Readonly<Record<string, ShownFile>>>({});
  const files = diffSkillFiles(before, after).map((diff, index) => ({
    diff,
    shown: changed[diff.path] ?? { open: index < OPEN_FILES, parts: index < OPEN_FILES ? 1 : 0 },
  }));
  return {
    files,
    show: (path: string, next: ShownFile) => setChanged({ ...changed, [path]: next }),
    hiddenFiles: files.filter(({ shown }) => shown.parts === 0).length,
    /** Of the files that were opened. */
    hiddenLines: files.reduce(
      (count, { diff, shown }) =>
        shown.parts === 0
          ? count
          : count + Math.max(0, skillDiffLines(diff).length - shown.parts * PART_LINES),
      0,
    ),
  };
}

export function SkillFileDiffs({
  files,
  show,
}: Pick<ReturnType<typeof useSkillFileDiffs>, "files" | "show">) {
  const gt = useGT();
  const [listed, setListed] = useState(FILES_AT_ONCE);
  if (files.length === 0)
    return <Text className="text-xs text-foreground-muted">{gt`Nothing is different.`}</Text>;
  return (
    <View className="gap-2">
      <Text className="text-xs font-t3-medium text-foreground-muted">
        {gt`${plural(
          { count: files.length },
          {
            one: part`${{ count: files.length }} changed file`,
            other: part`${{ count: files.length }} changed files`,
          },
        )}`}
      </Text>
      {files.slice(0, listed).map(({ diff, shown }) => (
        <FileDiffRow
          key={diff.path}
          diff={diff}
          shown={shown}
          onChange={(next) => show(diff.path, next)}
        />
      ))}
      <ShowMoreFiles
        left={files.length - listed}
        onPress={() => setListed((count) => count + FILES_AT_ONCE)}
      />
    </View>
  );
}
