import { useAtomValue } from "@effect/atom-react";
import { collectDelegations } from "@t3tools/client-runtime/moorage-delegation";
import { delegationResults } from "@t3tools/client-runtime/moorage-delegation-runs";
import {
  type DelegationLine,
  delegationLines,
  delegationNames,
} from "@t3tools/client-runtime/moorage-delegation-text";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { readComposerDraft } from "../state/composerDrafts.ts";
import { environmentPresentations } from "../state/environments.ts";
import { serverEnvironment } from "../state/server.ts";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads.ts";
import { Icon } from "../ui/Icon.tsx";
import { middleEllipsis } from "../ui/middleEllipsis.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { queueComposerDraft } from "../features/thread/Composer.tsx";
import { usageLevelColor } from "./accountUsage.tsx";
import { ACCOUNT_MAX_CHARS } from "./DelegateRowText.tsx";
import { useMinuteMs } from "./useServerUpdateActions.ts";

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly message: Pick<
    Parameters<typeof delegationResults>[0]["message"],
    "id" | "text" | "createdAt" | "runId"
  >;
  readonly onOpenThread: (threadId: ThreadId, title: string) => void;
}

/** Under a message that hands work over: what was asked for, and what really runs. */
export function DelegationRuns(props: Props) {
  if (collectDelegations(props.message.text).length === 0) return null;
  return <Lines {...props} />;
}

function Lines({ threadRef, message, onOpenThread }: Props) {
  const m = useMessages();
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));
  const children = useAtomValue(environmentThreadShells.descendantSubagentsAtom(threadRef));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(threadRef.environmentId));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useMinuteMs();
  if (!thread || !providers) return null;
  const names = delegationNames(providers);
  const results = delegationResults({
    message,
    runs: thread.projection.runs,
    messages: thread.projection.messages,
    subagents: thread.projection.subagents,
    turnItems: thread.projection.turnItems,
    anyDriver: names.anyDriver,
    isOutOfLimit: (childThreadId) =>
      children.find(({ id }) => id === childThreadId)?.lastErrorClass === "usage_limit",
  });
  const limits = { presentations, environmentId: threadRef.environmentId, now, children };
  const lines = results ? delegationLines(results, names, limits, m) : [];
  if (lines.length === 0) return null;
  return (
    <View layout={{ alignItems: "flex-end", gap: 2 }}>
      {lines.map((line) => (
        <Line key={line.at} line={line} threadRef={threadRef} onOpenThread={onOpenThread} />
      ))}
    </View>
  );
}

const ROW = { flexDirection: "row", alignItems: "center" } as const;

function Line({
  line,
  threadRef,
  onOpenThread,
}: Omit<Props, "message"> & { readonly line: DelegationLine }) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(false);
  const hasHelpers = line.helpers.length > 0;
  const write = (added: string) => {
    const { text } = readComposerDraft(`${threadRef.environmentId}:${threadRef.threadId}`);
    const separator = text === "" || /\s$/u.test(text) ? "" : " ";
    queueComposerDraft(threadRef, `${text}${separator}${added}`, "append");
  };
  return (
    <View layout={{ alignItems: "flex-end" }}>
      <Pressable
        disabled={!hasHelpers}
        onPress={() => setExpanded((value) => !value)}
        layout={{ ...ROW, minHeight: 32, gap: 4 }}
      >
        <Text fontSize={12} color={theme.muted} layout={{ flexShrink: 1 }}>
          {line.summary}
        </Text>
        {hasHelpers ? (
          <Icon
            name={expanded ? "chevron.up" : "chevron.down"}
            size={10}
            color={theme.iconSubtle}
          />
        ) : null}
      </Pressable>
      {line.warnings.map(({ text, action }) => (
        <View key={text} layout={{ ...ROW, flexWrap: "wrap", justifyContent: "flex-end", gap: 12 }}>
          <Text fontSize={12} color={theme.warningForeground}>
            {text}
          </Text>
          {action ? (
            <Pressable
              onPress={() => write(action.draft)}
              layout={{ minHeight: 32, justifyContent: "center" }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {action.label}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      {expanded
        ? line.helpers.map((helper) => (
            <Helper key={helper.id} helper={helper} onOpenThread={onOpenThread} />
          ))
        : null}
    </View>
  );
}

const STATE_ICONS = {
  working: "circle.dashed",
  done: "checkmark",
  stopped: "xmark",
  "out-of-limit": "exclamationmark.triangle",
} as const;

function Helper(props: {
  readonly helper: DelegationLine["helpers"][number];
  readonly onOpenThread: Props["onOpenThread"];
}) {
  const theme = useTheme();
  const { helper } = props;
  const { childThreadId } = helper;
  return (
    <Pressable
      disabled={childThreadId === null}
      accessibilityTitle={`${helper.title}, ${helper.stateLabel}, ${helper.account}`}
      onPress={() => {
        if (childThreadId !== null) props.onOpenThread(childThreadId, helper.title);
      }}
      layout={{ ...ROW, minHeight: 44, gap: 8 }}
    >
      <Icon
        name={STATE_ICONS[helper.state]}
        size={12}
        color={helper.state === "out-of-limit" ? usageLevelColor("low", "") : theme.iconSubtle}
      />
      <Text
        fontSize={14}
        color={theme.foreground}
        numberOfLines={1}
        ellipsizeMode="tail"
        layout={{ flexShrink: 1, minWidth: 0 }}
      >
        {helper.title}
      </Text>
      <Text fontSize={12} color={theme.muted} numberOfLines={1}>
        {middleEllipsis(helper.account, ACCOUNT_MAX_CHARS)}
      </Text>
    </Pressable>
  );
}
