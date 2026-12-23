import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsShown,
  changeMemoryLimit,
  describeAgentMemoryRow,
  memoryLimitRows,
  memoryNotes,
  type MemoryLimitRow,
} from "@t3tools/client-runtime/state/moorage-memory";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AgentMemoryRow } from "@t3tools/contracts/moorageMemory";
import type { TurnsPage } from "@t3tools/contracts/moorageTurns";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { memoryEnvironment } from "../../state/builds";
import { useQuietThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

function AgentRow(props: { readonly environmentId: EnvironmentId; readonly row: AgentMemoryRow }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, row } = props;
  const { thread } = row;
  const shell = useQuietThreadShell(
    thread === undefined || thread === null ? null : scopeThreadRef(environmentId, thread),
  );
  return (
    <View className="gap-0.5 px-4 py-2 pl-8">
      {thread === undefined ? (
        <Text className="text-sm text-foreground">{row.agent}</Text>
      ) : thread === null ? (
        <Text className="text-sm text-foreground-muted">
          <T>For no single thread</T>
        </Text>
      ) : (
        <Pressable
          accessibilityRole="link"
          className="active:opacity-70"
          onPress={() =>
            navigation.dispatch(StackActions.push("Thread", { environmentId, threadId: thread }))
          }
        >
          <Text className="text-sm font-t3-medium text-primary-text" numberOfLines={1}>
            {shell?.title.trim() || gt`a thread`}
          </Text>
        </Pressable>
      )}
      <Text className="text-xs tabular-nums text-foreground-muted">
        {thread === undefined ? "" : `${row.agent} · `}
        {describeAgentMemoryRow(row, m)}
      </Text>
    </View>
  );
}

/** What agents and heavy commands use, beside the limits they are held to. */
export function MemoryLimits(props: {
  readonly environmentId: EnvironmentId;
  readonly turns: TurnsPage;
  readonly onError: (notice: { readonly message: string; readonly description: string }) => void;
}) {
  const { environmentId, turns } = props;
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(memoryEnvironment.view(environmentId));
  const canChange = useAtomValue(memoryEnvironment.setLimit.permissionAtom(environmentId));
  const setLimit = useAtomCommand(memoryEnvironment.setLimit);
  const [choosing, setChoosing] = useState<MemoryLimitRow["of"] | null>(null);
  const [busy, setBusy] = useState<MemoryLimitRow["of"] | null>(null);
  const [showsAll, setShowsAll] = useState(false);
  if (view.state === "needs-update") {
    return (
      <SettingsSection title={gt`Memory`}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>
            Moorage Next on that computer needs an update to show what agents use there and to
            change these limits.
          </T>
        </Text>
      </SettingsSection>
    );
  }
  if (view.state !== "ok") return null;
  const { page } = view;
  const notes = memoryNotes(page, m);
  const each = page.agents?.each ?? [];
  const shown = agentsShown(each, showsAll);

  const handleSet = async (of: MemoryLimitRow["of"], bytes: number | null) => {
    setChoosing(null);
    setBusy(of);
    const failure = await changeMemoryLimit({
      of,
      bytes,
      isReserved: page.agents?.isReserved === true,
      resolve: m,
      setLimit: (input) => setLimit({ environmentId, input }),
      confirm: ({ title, message, confirm }) =>
        new Promise((resolve) =>
          Dialog.alert(
            title,
            message,
            [
              { text: gt`Cancel`, style: "cancel", onPress: () => resolve(false) },
              { text: confirm, style: "destructive", onPress: () => resolve(true) },
            ],
            { onDismiss: () => resolve(false) },
          ),
        ),
    });
    setBusy(null);
    if (failure !== null) {
      props.onError({ message: gt`Could not change the limit`, description: failure });
    }
  };

  return (
    <SettingsSection
      title={gt`Memory`}
      footer={[
        notes.refused,
        notes.unsupported ??
          gt`When agents reach a limit, the system ends the largest program among them, and the agent usually goes on. Ended shows what it was. Terminals you opened count for all agents together. Heavy commands wait until they fit their limit instead, and none that runs is ended for it.`,
        notes.reserved,
        notes.swap,
      ]
        .filter((line) => line !== null)
        .join("\n\n")}
    >
      {memoryLimitRows(page, turns, m).map((row) => (
        <View key={row.of}>
          {canChange && row.fixedBy === null ? (
            <ListActionRow
              label={row.label}
              description={row.facts}
              detail={row.chosen.label}
              loading={busy === row.of}
              disabled={busy !== null}
              onPress={() => setChoosing(choosing === row.of ? null : row.of)}
            />
          ) : (
            <View className="gap-0.5 px-4 py-3">
              <Text className="text-base text-foreground">{row.label}</Text>
              <Text className="text-sm tabular-nums text-foreground-muted">{row.facts}</Text>
              {canChange && row.fixedBy !== null ? (
                <Text className="text-xs text-foreground-muted">{row.fixedBy}</Text>
              ) : null}
            </View>
          )}
          {choosing === row.of
            ? row.choices.map((choice) => (
                <ListChoiceRow
                  key={String(choice.bytes)}
                  label={choice.label}
                  selected={choice === row.chosen}
                  onPress={() =>
                    choice === row.chosen ? setChoosing(null) : void handleSet(row.of, choice.bytes)
                  }
                />
              ))
            : null}
          {row.of === "all-agents"
            ? shown.map((agent) => (
                <AgentRow key={agent.id} environmentId={environmentId} row={agent} />
              ))
            : null}
          {row.of === "all-agents" && each.length > shown.length ? (
            <ListActionRow label={gt`Show more`} onPress={() => setShowsAll(true)} />
          ) : null}
        </View>
      ))}
    </SettingsSection>
  );
}
