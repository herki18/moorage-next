import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { formatBytes } from "@t3tools/shared/formatBytes";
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

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const inReadingOrder = (files: ReadonlyArray<MoorageSkillFile>) =>
  [...files].sort(
    (left, right) =>
      Number(right.path === "SKILL.md") - Number(left.path === "SKILL.md") ||
      compare(left.path, right.path),
  );

const fileIcon = (file: MoorageSkillFile) =>
  file.path.startsWith("scripts/") || file.executable ? "terminal" : "doc.text";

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
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator
      contentContainerStyle={{ padding: 14, minWidth: "100%" }}
    >
      <Text selectable className="font-mono text-xs leading-5 text-foreground">
        {text || " "}
      </Text>
    </ScrollView>
  );
}

/** The files as a list to open one by one, each shown whole. */
export function SkillFileList({ files }: { readonly files: ReadonlyArray<MoorageSkillFile> }) {
  const [open, setOpen] = useState<string | null>("SKILL.md");
  return (
    <View className="overflow-hidden rounded-xl border border-border-subtle bg-card">
      {inReadingOrder(files).map((file, index) => {
        const expanded = open === file.path;
        return (
          <View key={file.path} className={cn(index > 0 && "border-t border-border-subtle")}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setOpen(expanded ? null : file.path)}
              className="min-h-11 flex-row items-center gap-2 px-3 py-2 active:bg-row-hover"
            >
              <SymbolView name={fileIcon(file)} size={13} tintColorClassName="accent-icon-muted" />
              <Text className="min-w-0 flex-1 font-mono text-xs text-foreground">{file.path}</Text>
              <SymbolView
                name={expanded ? "chevron.up" : "chevron.down"}
                size={11}
                tintColorClassName="accent-icon-muted"
              />
            </Pressable>
            {expanded ? <FileText text={file.text} /> : null}
          </View>
        );
      })}
    </View>
  );
}

/** One file at a time, Markdown laid out, with the others above it as chips. */
export function SkillReader({ files }: { readonly files: ReadonlyArray<MoorageSkillFile> }) {
  const gt = useGT();
  const styles = useMarkdownPreviewStyles();
  const [path, setPath] = useState("SKILL.md");
  const [asText, setAsText] = useState(false);
  const ordered = inReadingOrder(files);
  const file = ordered.find((entry) => entry.path === path) ?? ordered[0];
  if (file === undefined) return null;

  const select = (next: string) => {
    setPath(next);
    setAsText(false);
  };
  const openLink = (href: string) => {
    const target = linkedPath(href, file.path);
    if (target !== null && files.some((entry) => entry.path === target)) select(target);
    else void tryOpenWebLink(href, "markdown-link");
  };
  const isMarkdown = /\.(?:md|markdown)$/i.test(file.path);
  const markdown = isMarkdown ? maskMarkdownFrontmatter(file.text).trim() : "";
  const lines = file.text === "" ? 0 : file.text.replace(/\n$/, "").split("\n").length;

  return (
    <View className="gap-3 px-4 pt-4">
      {ordered.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, alignItems: "center" }}
        >
          {ordered.map((entry) => (
            <Chip
              key={entry.path}
              label={entry.path}
              icon={fileIcon(entry)}
              selected={entry.path === file.path}
              onPress={() => select(entry.path)}
            />
          ))}
        </ScrollView>
      ) : null}

      <View className="flex-row items-center justify-between gap-2 px-1">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="font-mono text-xs font-t3-medium text-foreground-muted">
            {file.path}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {[
              gt`${plural({ count: lines }, { one: part`${{ count: lines }} line`, other: part`${{ count: lines }} lines` })}`,
              formatBytes(new TextEncoder().encode(file.text).byteLength),
              ...(file.executable ? [gt`Executable`] : []),
            ].join(" · ")}
          </Text>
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
          <FileText text={file.text} />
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
