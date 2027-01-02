import { useAtomValue } from "@effect/atom-react";
import { handsWorkOver, usedUpNotice } from "@t3tools/client-runtime/moorage-delegation-text";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "../state/environments.ts";
import { environmentThreadShells } from "../state/threads.ts";
import { colorWithAlpha, useTheme } from "../ui/theme.ts";
import { useMinuteMs } from "./useServerUpdateActions.ts";

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly draft: string;
  /** What the message will run on. */
  readonly selection: ModelSelection | null;
}

/** Says that the account a message hands work over from is used up itself. */
export function UsedUpNotice({ draft, selection, threadRef }: Props) {
  return selection !== null && handsWorkOver(draft) ? (
    <Asked selection={selection} threadRef={threadRef} />
  ) : null;
}

function Asked(props: { readonly threadRef: ScopedThreadRef; readonly selection: ModelSelection }) {
  const theme = useTheme();
  const resolve = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(props.threadRef));
  const notice = usedUpNotice({
    presentations,
    environmentId: props.threadRef.environmentId,
    selection: props.selection,
    runtime: thread?.runtime,
    now: useMinuteMs(),
    resolve,
  });
  if (notice === null) return null;
  return (
    // Drawn as the usage limit card that stands here once a turn has stopped.
    <View
      layout={{ gap: 4, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: colorWithAlpha(theme.warningForeground, 0x40 / 255),
        cornerRadius: 12,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.warningForeground} numberOfLines={0}>
        {notice.title}
      </Text>
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
        {notice.detail}
      </Text>
    </View>
  );
}
