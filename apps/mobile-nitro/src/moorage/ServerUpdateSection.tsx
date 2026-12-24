/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  describeServerUpdate,
  type ServerUpdateAction,
} from "@t3tools/client-runtime/moorage-server-update";
import { splitMoreInfoLink } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Text } from "nitro-ui-renderer";

import { ActionRow, TextBlock } from "../features/settings/controls.tsx";
import { openAppLink } from "../navigation/rootNavigation.ts";
import { openUrl } from "../platform/native.ts";
import { serverEnvironment } from "../state/server.ts";
import { GroupedRow, GroupedSection } from "../ui/Grouped.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { useTheme } from "../ui/theme.ts";
import { useMinuteMs, useServerUpdateActions } from "./useServerUpdateActions.ts";

const ACTION_ICON: Record<ServerUpdateAction, string> = {
  drain: "clock.arrow.circlepath",
  cancel: "xmark.circle",
  install: "arrow.up.circle",
};

const formatTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** What holds a downloaded update, and the ways to go on. Nothing while there is no update. */
export function ServerUpdateSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(environmentId));
  const actions = useServerUpdateActions(environmentId);
  const view = describeServerUpdate(
    status,
    toServerClock(environmentId, useMinuteMs()),
    formatTime,
  );
  if (view === null) return null;
  const failure = actions.error ?? view.failure;
  const error = failure === null ? null : splitMoreInfoLink(failure);
  const moreInfoUrl = error?.moreInfoUrl ?? null;
  const inert = !actions.canSend || actions.busy !== null;
  const rowButton = (label: string, onPress: () => void) => (
    <Pressable onPress={inert ? () => undefined : onPress} layout={{ padding: 8 }}>
      <Text fontSize={15} color={inert ? theme.tertiary : theme.primaryText}>
        {label}
      </Text>
    </Pressable>
  );

  return (
    <>
      <GroupedSection title="Server update">
        <TextBlock title={view.title} lines={[view.detail, view.progress?.label]} />
        {error === null ? null : <TextBlock lines={[error.text]} tone="danger" />}
        {moreInfoUrl === null ? null : (
          <ActionRow icon="safari" title="More info" onPress={() => openUrl(moreInfoUrl)} />
        )}
        {view.actions.map(({ id, label }) => (
          <ActionRow
            key={id}
            icon={ACTION_ICON[id]}
            title={label}
            busy={actions.busy === id}
            disabled={!actions.canUpdate || actions.busy !== null}
            onPress={() => actions.act(id)}
          />
        ))}
      </GroupedSection>
      {view.sections.map((section) => (
        <GroupedSection key={section.title} title={`${section.title} (${section.rows.length})`}>
          {section.rows.map(({ stopRunId, ...row }) => (
            <GroupedRow
              key={row.key}
              {...(row.nested ? { icon: "arrow.turn.down.right" } : {})}
              title={row.title}
              subtitle={row.detail}
              onPress={() => openAppLink({ kind: "thread", environmentId, threadId: row.threadId })}
              accessory={
                stopRunId !== null
                  ? rowButton("Stop", () => actions.stop(row.threadId, stopRunId))
                  : row.canSendNow
                    ? rowButton("Send now", () => actions.sendNow(row.threadId))
                    : null
              }
            />
          ))}
          {section.more === null ? null : <TextBlock lines={[section.more]} />}
        </GroupedSection>
      ))}
    </>
  );
}
