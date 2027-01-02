import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { collectDelegations } from "@t3tools/client-runtime/moorage-delegation";
import { delegationResults } from "@t3tools/client-runtime/moorage-delegation-runs";
import {
  type DelegationLine,
  delegationLines,
  delegationNames,
} from "@t3tools/client-runtime/moorage-delegation-text";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useOpenThreadInspector } from "../../features/threads/thread-inspector-navigation";
import { useNowMinuteMs } from "../../lib/clock";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import {
  captureComposerDraftInsertion,
  insertComposerDraftText,
} from "../../state/use-composer-drafts";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly message: Pick<
    Parameters<typeof delegationResults>[0]["message"],
    "id" | "text" | "createdAt" | "runId"
  >;
}

/** Under a message that hands work over: what was asked for, and what really runs. */
export function DelegationRuns(props: Props) {
  if (collectDelegations(props.message.text).length === 0) return null;
  return <Lines {...props} />;
}

function Lines({ environmentId, threadId, message }: Props) {
  const m = useMessages();
  const ref = scopeThreadRef(environmentId, threadId);
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(ref));
  const children = useAtomValue(environmentThreadShells.descendantSubagentsAtom(ref));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = useNowMinuteMs();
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
  const limits = { presentations, environmentId, now, children };
  const lines = results ? delegationLines(results, names, limits, m) : [];
  if (lines.length === 0) return null;
  return (
    <View className="mt-1 max-w-full items-end self-end">
      {lines.map((line) => (
        <Line key={line.at} line={line} environmentId={environmentId} threadId={threadId} />
      ))}
    </View>
  );
}

function Line({
  line,
  environmentId,
  threadId,
}: Omit<Props, "message"> & { readonly line: DelegationLine }) {
  const [expanded, setExpanded] = useState(false);
  const hasHelpers = line.helpers.length > 0;
  const write = (draft: string) => {
    const draftKey = scopedThreadKey(environmentId, threadId);
    const { text } = captureComposerDraftInsertion(draftKey);
    const separator = text === "" || /\s$/u.test(text) ? "" : " ";
    insertComposerDraftText(draftKey, `${separator}${draft}`, {
      text,
      start: text.length,
      end: text.length,
    });
  };
  return (
    <View className="max-w-full items-end">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        disabled={!hasHelpers}
        hitSlop={8}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-8 flex-row items-center gap-1 active:opacity-60"
      >
        <Text className="shrink text-right text-xs text-foreground-muted">{line.summary}</Text>
        {hasHelpers ? (
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={10}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        ) : null}
      </Pressable>
      {line.warnings.map(({ text, action }) => (
        <View key={text} className="flex-row flex-wrap items-center justify-end gap-x-3">
          <Text className="text-xs text-warning-foreground">{text}</Text>
          {action ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => write(action.draft)}
              className="min-h-8 justify-center active:opacity-60"
            >
              <Text className="font-t3-medium text-xs text-foreground">{action.label}</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      {expanded
        ? line.helpers.map((helper) => (
            <Helper
              key={helper.id}
              helper={helper}
              environmentId={environmentId}
              threadId={threadId}
            />
          ))
        : null}
    </View>
  );
}

const STATE_SYMBOLS = {
  working: { name: "circle.dashed", tint: "accent-icon-subtle" },
  done: { name: "checkmark", tint: "accent-green-500" },
  stopped: { name: "xmark", tint: "accent-icon-subtle" },
  "out-of-limit": { name: "pause.fill", tint: "accent-warning-foreground" },
} as const satisfies Record<string, { readonly name: AppSymbolName; readonly tint: string }>;

function Helper({
  helper,
  environmentId,
  threadId,
}: Omit<Props, "message"> & { readonly helper: DelegationLine["helpers"][number] }) {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const { childThreadId } = helper;
  const { name, tint } = STATE_SYMBOLS[helper.state];
  return (
    <Pressable
      accessibilityRole={childThreadId === null ? undefined : "link"}
      accessibilityLabel={`${helper.title}, ${helper.stateLabel}, ${helper.account}`}
      disabled={childThreadId === null}
      onPress={() => {
        if (childThreadId === null) return;
        const target = { environmentId, threadId: childThreadId };
        if (openInspector({ environmentId, threadId }, { type: "thread", ...target })) return;
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: String(environmentId),
            threadId: String(childThreadId),
          }),
        );
      }}
      className="min-h-11 w-full flex-row items-center gap-2 active:opacity-60"
    >
      <SymbolView name={name} size={12} tintColorClassName={tint} type="monochrome" />
      <Text
        className="min-w-0 text-sm text-foreground"
        // Gives way before the account, whose end tells similar names apart.
        style={{ flexShrink: 99999 }}
        numberOfLines={1}
      >
        {helper.title}
      </Text>
      <Text
        className="ml-auto shrink text-xs text-foreground-muted"
        numberOfLines={1}
        ellipsizeMode="middle"
      >
        {helper.account}
      </Text>
    </Pressable>
  );
}
