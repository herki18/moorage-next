import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { imageMimeType } from "@t3tools/shared/image";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { part, plural, T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Chip } from "../components/ui/Chip";
import { useMarkdownPreviewStyles } from "../features/files/FileMarkdownPreview";
import { cn } from "../lib/cn";
import { tryOpenWebLink } from "../lib/openExternalUrl";
import { SelectableMarkdownText } from "../native/SelectableMarkdownText";
import { SkillBinaryFile } from "./SkillBinaryFile";
import { FILES_AT_ONCE, ShowMoreFiles, ShowMoreLines } from "./SkillShowMore";

const LINES_AT_ONCE = 500;
/** Longer Markdown shows as text: laying it out at once would hold up the page. */
const LAID_OUT_LENGTH = 256 * 1024;

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const inReadingOrder = (files: ReadonlyArray<MoorageSkillFile>) =>
  [...files].sort(
    (left, right) =>
      Number(right.path === "SKILL.md") - Number(left.path === "SKILL.md") ||
      compare(left.path, right.path),
  );

const fileIcon = (file: MoorageSkillFile) =>
  file.path.startsWith("scripts/") || file.executable
    ? "terminal"
    : file.binary !== undefined && imageMimeType({ name: file.path, mimeType: "" }) !== null
      ? "photo"
      : "doc.text";

/** The skill's file a link in `from` leads to, or null. */
function linkedPath(href: string, from: string): string | null {
  const [path = ""] = href.split(/[?#]/);
  if (path === "" || /^[a-z][a-z\d+.-]*:/i.test(path)) return null;
  try {
    const parts = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
    for (const segment of decodeURIComponent(path).split("/")) {
      if (segment === "..") parts.pop();
      else if (segment !== "" && segment !== ".") parts.push(segment);
    }
    return parts.join("/");
  } catch {
    return null;
  }
}

function FileText({ text }: { readonly text: string }) {
  const [shown, setShown] = useState(LINES_AT_ONCE);
  const lines = text.replace(/\n$/, "").split("\n");
  return (
    <View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator
        contentContainerStyle={{ padding: 14, minWidth: "100%" }}
      >
        <Text selectable className="font-mono text-xs leading-5 text-foreground">
          {lines.slice(0, shown).join("\n") || " "}
        </Text>
      </ScrollView>
      <ShowMoreLines
        left={lines.length - shown}
        onPress={() => setShown((count) => count + LINES_AT_ONCE)}
      />
    </View>
  );
}

function FileContent({ file }: { readonly file: MoorageSkillFile }) {
  return file.binary === undefined ? (
    <FileText text={file.text} />
  ) : (
    <View className="p-3">
      <SkillBinaryFile path={file.path} binary={file.binary} />
    </View>
  );
}

/** The files as a list to open one by one. */
export function SkillFileList({ files }: { readonly files: ReadonlyArray<MoorageSkillFile> }) {
  const [open, setOpen] = useState<string | null>("SKILL.md");
  const [listed, setListed] = useState(FILES_AT_ONCE);
  return (
    <View className="overflow-hidden rounded-xl border border-border-subtle bg-card">
      {inReadingOrder(files)
        .slice(0, listed)
        .map((file, index) => {
          const expanded = open === file.path;
          return (
            <View key={file.path} className={cn(index > 0 && "border-t border-border-subtle")}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded }}
                onPress={() => setOpen(expanded ? null : file.path)}
                className="min-h-11 flex-row items-center gap-2 px-3 py-2 active:bg-row-hover"
              >
                <SymbolView
                  name={fileIcon(file)}
                  size={13}
                  tintColorClassName="accent-icon-muted"
                />
                <Text className="min-w-0 flex-1 font-mono text-xs text-foreground">
                  {file.path}
                </Text>
                <SymbolView
                  name={expanded ? "chevron.up" : "chevron.down"}
                  size={11}
                  tintColorClassName="accent-icon-muted"
                />
              </Pressable>
              {expanded ? <FileContent file={file} /> : null}
            </View>
          );
        })}
      <ShowMoreFiles
        left={files.length - listed}
        onPress={() => setListed((count) => count + FILES_AT_ONCE)}
      />
    </View>
  );
}

/** One file at a time, Markdown laid out, with the others above it as chips. */
export function SkillReader({ files }: { readonly files: ReadonlyArray<MoorageSkillFile> }) {
  const gt = useGT();
  const styles = useMarkdownPreviewStyles();
  const [path, setPath] = useState("SKILL.md");
  const [asText, setAsText] = useState(false);
  const [listed, setListed] = useState(FILES_AT_ONCE);
  const ordered = inReadingOrder(files);
  const file = ordered.find((entry) => entry.path === path) ?? ordered[0];
  if (file === undefined) return null;
  // A link can lead to a file further on.
  const chips = ordered.filter((entry, index) => index < listed || entry === file);
  const unlisted = ordered.length - chips.length;

  const select = (next: string) => {
    setPath(next);
    setAsText(false);
  };
  const openLink = (href: string) => {
    const target = linkedPath(href, file.path);
    if (target !== null && files.some((entry) => entry.path === target)) select(target);
    else void tryOpenWebLink(href, "markdown-link");
  };
  const isMarkdown =
    file.binary === undefined &&
    /\.(?:md|markdown)$/i.test(file.path) &&
    file.text.length <= LAID_OUT_LENGTH;
  const markdown = isMarkdown ? maskMarkdownFrontmatter(file.text).trim() : "";
  const lines = file.text === "" ? 0 : file.text.replace(/\n$/, "").split("\n").length;
  const facts = [
    // The size of a file that is not text shows with what it is, below.
    ...(file.binary === undefined
      ? [
          gt`${plural({ count: lines }, { one: part`${{ count: lines }} line`, other: part`${{ count: lines }} lines` })}`,
          formatBytes(new TextEncoder().encode(file.text).byteLength),
        ]
      : []),
    ...(file.executable ? [gt`Executable`] : []),
  ];

  return (
    <View className="gap-3 px-4 pt-4">
      {ordered.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, alignItems: "center" }}
        >
          {chips.map((entry) => (
            <Chip
              key={entry.path}
              label={entry.path}
              icon={fileIcon(entry)}
              selected={entry.path === file.path}
              onPress={() => select(entry.path)}
            />
          ))}
          {unlisted > 0 ? (
            <Chip
              icon="chevron.right"
              label={gt({ context: "files not listed yet" })`${{ count: unlisted }} more`}
              onPress={() => setListed(listed + FILES_AT_ONCE)}
            />
          ) : null}
        </ScrollView>
      ) : null}

      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="font-mono text-xs font-t3-medium text-foreground-muted">
            {file.path}
          </Text>
          {facts.length === 0 ? null : (
            <Text className="text-xs text-foreground-muted">{facts.join(" · ")}</Text>
          )}
        </View>
        {isMarkdown ? (
          <Chip
            size="small"
            label={asText ? gt`Show formatted` : gt`Show as text`}
            onPress={() => setAsText(!asText)}
          />
        ) : null}
      </View>

      <View className="overflow-hidden rounded-2xl border border-border bg-card">
        {!isMarkdown || asText ? (
          <FileContent key={file.path} file={file} />
        ) : (
          <View className="p-4">
            {markdown === "" ? (
              <Text className="text-sm text-foreground-muted">
                <T>This file has no text yet.</T>
              </Text>
            ) : (
              <SelectableMarkdownText
                markdown={markdown}
                textStyle={styles.nativeTextStyle}
                onLinkPress={openLink}
              />
            )}
          </View>
        )}
      </View>
    </View>
  );
}
