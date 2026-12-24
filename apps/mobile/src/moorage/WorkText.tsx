import { useAtomValue } from "@effect/atom-react";

import { AppText as Text } from "../components/ui/AppText";
import { useMarkdownPreviewStyles } from "../features/files/FileMarkdownPreview";
import { SelectableMarkdownText } from "../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../native/useOpenPullRequest";
import { plainMarkdown } from "./plainMarkdown";
import { workHomeAtom } from "./products";
import { useWorkMentions } from "./workMentions";

/** An item's plain text, with the other items it names as pills. */
export function WorkText({ text, own }: { readonly text: string; readonly own: number }) {
  const styles = useMarkdownPreviewStyles();
  const workItems = useWorkMentions(useAtomValue(workHomeAtom) ?? undefined, text, false, own);
  const openLink = useOpenPullRequest();
  if (workItems === undefined)
    return (
      <Text selectable className="text-base leading-6 text-foreground">
        {text}
      </Text>
    );
  return (
    <SelectableMarkdownText
      markdown={plainMarkdown(text)}
      textStyle={styles.nativeTextStyle}
      workItems={workItems}
      onLinkPress={(href) => void openLink(href)}
      fileContextMenu={noFileMenu}
      preserveSoftBreaks
    />
  );
}

/** Android opens a pill's menu only where a text has menus at all. */
export const noFileMenu = () => undefined;
