import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsShown,
  changeMemoryLimit,
  describeAgentMemoryRow,
  memoryLimitRows,
  memoryNotes,
  type MemoryLimitRow,
} from "@t3tools/client-runtime/state/moorage-memory";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AgentMemoryRow } from "@t3tools/contracts/moorageMemory";
import type { TurnsPage } from "@t3tools/contracts/moorageTurns";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { memoryEnvironment } from "../../state/builds.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, TextBlock } from "./controls.tsx";

const NO_THREAD = ThreadId.make("_");

function AgentRow(props: { readonly environmentId: EnvironmentId; readonly row: AgentMemoryRow }) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, row } = props;
  const { thread } = row;
  const shell = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(environmentId, thread ?? NO_THREAD),
    ),
  );
  const use = describeAgentMemoryRow(row, m);
  return (
    <View layout={{ gap: 2, paddingLeft: 34, paddingRight: 18, paddingTop: 6, paddingBottom: 6 }}>
      {thread === undefined || thread === null ? (
        <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
          {thread === undefined ? row.agent : m(msg("For no single thread"))}
        </Text>
      ) : (
        <Pressable onPress={() => openAppLink({ kind: "thread", environmentId, threadId: thread })}>
          <Text fontSize={15} color={theme.primary} numberOfLines={1}>
            {shell?.title.trim() || m(msg("a thread"))}
          </Text>
        </Pressable>
      )}
      <Text fontSize={13} color={theme.muted} numberOfLines={0}>
        {thread === undefined ? use : `${row.agent} · ${use}`}
      </Text>
    </View>
  );
}

/** What agents and heavy commands use, beside the limits they are held to. */
export function MemoryLimits(props: {
  readonly environmentId: EnvironmentId;
  readonly turns: TurnsPage;
}) {
  const { environmentId, turns } = props;
  const m = useMessages();
  const view = useAtomValue(memoryEnvironment.view(environmentId));
  const canChange = useAtomValue(memoryEnvironment.setLimit.permissionAtom(environmentId));
  const [choosing, setChoosing] = useState<MemoryLimitRow["of"] | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [showsAll, setShowsAll] = useState(false);
  if (view.state === "needs-update") {
    return (
      <GroupedSection title={m(msg("Memory"))}>
        <TextBlock
          lines={[
            m(
              msg(
                "Moorage Next on that computer needs an update to show what agents use there and to change these limits.",
              ),
            ),
          ]}
        />
      </GroupedSection>
    );
  }
  if (view.state !== "ok") return null;
  const { page } = view;
  const notes = memoryNotes(page, m);
  const each = page.agents?.each ?? [];
  const shown = agentsShown(each, showsAll);

  const handleSet = async (of: MemoryLimitRow["of"], bytes: number | null) => {
    setChoosing(null);
    setIsBusy(true);
    const failure = await changeMemoryLimit({
      of,
      bytes,
      isReserved: page.agents?.isReserved === true,
      resolve: mNow,
      setLimit: (input) =>
        runAtomCommand(appAtomRegistry, memoryEnvironment.setLimit, { environmentId, input }),
      confirm: ({ title, message, confirm }) =>
        confirmAlert({ title, message, confirmTitle: confirm, destructive: true }),
    });
    setIsBusy(false);
    if (failure !== null) void showAlert(mNow(msg("Could not change the limit")), failure);
  };

  return (
    <GroupedSection
      title={m(msg("Memory"))}
      footer={[
        notes.refused,
        notes.unsupported ??
          m(
            msg(
              "When agents reach a limit, the system ends the largest program among them, and the agent usually goes on. Ended shows what it was. Terminals you opened count for all agents together. Heavy commands wait until they fit their limit instead, and none that runs is ended for it.",
            ),
          ),
        notes.reserved,
        notes.swap,
      ]
        .filter((line) => line !== null)
        .join("\n\n")}
    >
      {memoryLimitRows(page, turns, m).map((row) => (
        <View key={row.of}>
          <TextBlock title={row.label} lines={[row.facts, canChange ? row.fixedBy : null]} />
          {!canChange || row.fixedBy !== null ? null : choosing === row.of ? (
            row.choices.map((choice) => (
              <ChoiceRow
                key={String(choice.bytes)}
                title={choice.label}
                selected={choice === row.chosen}
                onPress={() =>
                  choice === row.chosen ? setChoosing(null) : void handleSet(row.of, choice.bytes)
                }
              />
            ))
          ) : (
            <ActionRow
              icon="chevron.down"
              title={row.chosen.label}
              disabled={isBusy}
              onPress={() => setChoosing(row.of)}
            />
          )}
          {row.of === "all-agents"
            ? shown.map((agent) => (
                <AgentRow key={agent.id} environmentId={environmentId} row={agent} />
              ))
            : null}
          {row.of === "all-agents" && each.length > shown.length ? (
            <ActionRow
              icon="chevron.down"
              title={m(msg("Show more"))}
              onPress={() => setShowsAll(true)}
            />
          ) : null}
        </View>
      ))}
    </GroupedSection>
  );
}
