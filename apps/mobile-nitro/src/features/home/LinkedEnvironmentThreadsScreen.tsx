import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SETTINGS_SECTION_GAP, SettingsPage } from "../settings/controls.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { workflowQueryError } from "../workflows/WorkflowStepCard.tsx";

/**
 * apps/mobile's LinkedEnvironmentThreadsSheet: a linked machine's threads, read once on open
 * through `viaEnvironmentId`. Each opens read-only.
 */
export function LinkedEnvironmentThreadsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["LinkedEnvironmentThreads"];
  const [target] = useState(() => ({
    environmentId: EnvironmentId.make(params.viaEnvironmentId),
    input: { environmentId: EnvironmentId.make(params.environmentId) },
  }));
  const result = useAtomValue(peerLinkEnvironment.threads(target));
  const refresh = useAtomRefresh(peerLinkEnvironment.threads(target));
  const nowMs = useNowMinuteMs();
  const data = AsyncResult.getOrElse(result, () => null);
  const error = result._tag === "Failure" ? workflowQueryError(result.cause, m) : null;
  const threads = data?.threads ?? [];
  const radius = Platform.OS === "android" ? 28 : 24;
  return (
    <SettingsPage
      lazy
      gap={0}
      refreshControl={{ refreshing: result.waiting && data !== null, onRefresh: refresh }}
    >
      {error === null ? null : (
        <View key="error" layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
          <GroupedSection title={m(msg("Could not load threads"))}>
            <GroupedRow title={error} tint={theme.danger} />
            <GroupedRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={refresh} />
          </GroupedSection>
        </View>
      )}
      {data === null ? (
        error === null ? (
          <Note key="loading">{m(msg`Reading from ${{ label: params.label }}…`)}</Note>
        ) : null
      ) : threads.length === 0 ? (
        <View key="empty" layout={{ gap: 4 }}>
          <Note>{m(msg`No threads on ${{ label: params.label }}`)}</Note>
          <Note>{m(msg("Its active threads show up here."))}</Note>
        </View>
      ) : (
        threads.map((thread, index) => {
          const first = index === 0;
          const last = index === threads.length - 1;
          const subtitle = [
            thread.projectTitle,
            thread.working
              ? m(msg("Working"))
              : thread.shelf === undefined
                ? null
                : thread.shelf === "settled"
                  ? m(msg({ context: "thread status" })`Settled`)
                  : m(msg({ context: "thread status" })`Snoozed`),
          ].filter((part): part is string => Boolean(part));
          return (
            <View key={thread.id} layout={{ paddingBottom: last ? SETTINGS_SECTION_GAP : 0 }}>
              <View
                layout={{ overflow: "hidden" }}
                style={{
                  background: theme.groupedCard,
                  cornerRadius: first || last ? radius : 0,
                  maskedCorners: [
                    ...(first ? (["topLeft", "topRight"] as const) : []),
                    ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
                  ],
                }}
              >
                <GroupedRow
                  title={thread.title || m(msg("Untitled thread"))}
                  {...(subtitle.length === 0 ? {} : { subtitle: subtitle.join(" · ") })}
                  detail={formatCompactRelativeTime(DateTime.formatIso(thread.updatedAt), m, nowMs)}
                  onPress={() =>
                    navigation.push("LinkedThread", {
                      viaEnvironmentId: target.environmentId,
                      environmentId: target.input.environmentId,
                      threadId: thread.id,
                      label: params.label,
                      ...(thread.title === "" ? {} : { title: thread.title }),
                    })
                  }
                />
              </View>
            </View>
          );
        })
      )}
      {data?.truncated ? (
        <Note key="truncated">
          {m(msg`Showing the newest ${{ count: threads.length }} threads.`)}
        </Note>
      ) : null}
    </SettingsPage>
  );
}
