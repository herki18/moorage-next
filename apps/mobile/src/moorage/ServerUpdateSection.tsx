/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  describeServerUpdate,
  type ServerUpdateAction,
} from "@t3tools/client-runtime/moorage-server-update";
import { splitMoreInfoLink } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { ListActionRow } from "../components/ui/ListActionRow";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { useSelectWorkspaceDetail } from "../features/layout/workspace/useSelectWorkspaceDetail";
import { cn } from "../lib/cn";
import { useNowMinuteMs } from "../lib/clock";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { serverEnvironment } from "../state/server";
import { useServerUpdateActions } from "./useServerUpdateActions";

const ACTION_ICON = {
  drain: "arrow.clockwise",
  cancel: "xmark.circle",
  install: "arrow.up.circle",
} as const satisfies Record<ServerUpdateAction, string>;

const formatTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** What holds a downloaded update, and the ways to go on. Nothing while there is no update. */
export function ServerUpdateSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const selectDetail = useSelectWorkspaceDetail();
  const status = useAtomValue(serverEnvironment.updateStatusValueAtom(environmentId));
  const actions = useServerUpdateActions(environmentId);
  const nowMs = toServerClock(environmentId, useNowMinuteMs(status !== null));
  const view = describeServerUpdate(status, nowMs, formatTime);
  if (view === null) return null;
  const failure = actions.error ?? view.failure;
  const error = failure === null ? null : splitMoreInfoLink(failure);
  const moreInfoUrl = error?.moreInfoUrl ?? null;

  return (
    <SettingsSection title="Server update">
      <View className="gap-4 p-4">
        <View className="gap-1">
          <Text className="font-t3-medium text-base text-foreground">{view.title}</Text>
          <Text className="text-sm text-foreground-muted">{view.detail}</Text>
        </View>
        {error === null ? null : (
          <Text selectable className="text-sm text-danger-foreground">
            {error.text}
            {moreInfoUrl === null ? null : (
              <>
                {" "}
                <Text
                  accessibilityRole="link"
                  className="underline"
                  onPress={() => void tryOpenExternalUrl(moreInfoUrl)}
                >
                  More info
                </Text>
              </>
            )}
          </Text>
        )}
        {view.progress === null ? null : (
          <View className="gap-1.5">
            <View className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
              <View
                className="h-full rounded-full bg-primary"
                style={{ width: `${Math.round(view.progress.fraction * 100)}%` }}
              />
            </View>
            <Text className="text-xs text-foreground-muted">{view.progress.label}</Text>
          </View>
        )}
        {view.sections.map((section) => (
          <View key={section.title} className="gap-1">
            <Text className="font-t3-medium text-xs text-foreground-muted">
              {section.title} ({section.rows.length})
            </Text>
            {section.rows.map((row) => {
              const { stopRunId, threadId } = row;
              return (
                <View
                  key={row.key}
                  className={cn("min-h-11 flex-row items-center gap-2", row.nested && "pl-5")}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Open ${row.title}`}
                    className="min-w-0 flex-1 py-1.5 active:opacity-70"
                    onPress={() =>
                      selectDetail({
                        name: "Thread",
                        params: {
                          environmentId: String(environmentId),
                          threadId: String(threadId),
                        },
                      })
                    }
                  >
                    <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                      {row.title}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {row.detail}
                    </Text>
                  </Pressable>
                  {stopRunId === null ? null : (
                    <Button
                      size="compact"
                      label="Stop"
                      accessibilityLabel={`Stop ${row.title}`}
                      disabled={!actions.canSend || actions.busy !== null}
                      onPress={() => actions.stop(threadId, stopRunId)}
                    />
                  )}
                  {row.canSendNow ? (
                    <Button
                      size="compact"
                      label="Send now"
                      accessibilityLabel={`Send the message in ${row.title} now`}
                      disabled={!actions.canSend || actions.busy !== null}
                      onPress={() => actions.sendNow(threadId)}
                    />
                  ) : null}
                </View>
              );
            })}
            {section.more === null ? null : (
              <Text className="text-xs text-foreground-muted">{section.more}</Text>
            )}
          </View>
        ))}
      </View>
      {view.actions.map(({ id, label }) => (
        <ListActionRow
          key={id}
          icon={ACTION_ICON[id]}
          label={label}
          disabled={!actions.canUpdate || actions.busy !== null}
          loading={actions.busy === id}
          onPress={() => actions.act(id)}
        />
      ))}
    </SettingsSection>
  );
}
