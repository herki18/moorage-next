import { LegendList } from "@legendapp/list/react-native";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkThreadSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironments } from "../../state/environments";
import type { LinkedEnvironmentToAdd } from "../../state/linkedThread";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";

export type LinkedEnvironmentThreadsParams = {
  readonly viaEnvironmentId: string;
  readonly environmentId: string;
  readonly label: string;
};

/**
 * Lists a linked machine's threads through the environment that links to it, for a device with no
 * route of its own to that machine. Shown only to a session that may read threads there.
 */
export function LinkedEnvironmentThreadsButton(props: {
  readonly machine: LinkedEnvironmentToAdd;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const canRead = useEnvironmentScope(props.machine.viaEnvironmentId, AuthOrchestrationReadScope);
  if (!canRead) return null;
  return (
    <Button
      size="compact"
      tone="secondary"
      label={gt`Browse threads`}
      onPress={() =>
        navigation.dispatch(
          StackActions.push("LinkedEnvironmentThreads", {
            viaEnvironmentId: props.machine.viaEnvironmentId,
            environmentId: props.machine.environmentId,
            label: props.machine.label,
          }),
        )
      }
    />
  );
}

/** A linked machine's threads, read once on open through `viaEnvironmentId`; each opens read-only. */
export function LinkedEnvironmentThreadsSheet({
  route,
}: StaticScreenProps<LinkedEnvironmentThreadsParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const openLinkedRead = useOpenLinkedThreadRead();
  const viaEnvironmentId = EnvironmentId.make(route.params.viaEnvironmentId);
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const label = route.params.label;
  const via =
    useEnvironments().environments.find(
      (environment) => environment.environmentId === viaEnvironmentId,
    )?.label ?? gt`this environment`;
  const query = useEnvironmentQuery(
    peerLinkEnvironment.threads({ environmentId: viaEnvironmentId, input: { environmentId } }),
  );
  const threads = query.data?.threads ?? [];
  const initialLoad = query.data === null && query.error === null;
  const open = (thread: PeerLinkThreadSummary) =>
    openLinkedRead(
      { environmentId, threadId: thread.id },
      { viaEnvironmentId, label },
      thread.title === "" ? null : thread.title,
    );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar
        title={gt`Threads on ${{ label }}`}
        subtitle={gt`Read-only, through ${{ via }}`}
        onClose={() => navigation.goBack()}
        refresh={{
          accessibilityLabel: gt`Refresh threads`,
          disabled: query.isPending,
          onPress: query.refresh,
        }}
      />
      <ScreenContent>
        <LegendList
          renderScrollComponent={NativeScrollView}
          className="flex-1"
          contentContainerStyle={{
            paddingBottom: Platform.OS === "ios" ? 32 : Math.max(insets.bottom, 16) + 16,
            paddingHorizontal: 16,
            paddingTop: 16,
          }}
          contentInsetAdjustmentBehavior="automatic"
          data={threads}
          estimatedItemSize={72}
          keyExtractor={(thread) => thread.id}
          ListHeaderComponent={
            query.error === null ? null : (
              <View
                accessibilityLiveRegion="polite"
                className="mb-4 gap-1 rounded-2xl border border-danger-border bg-danger px-3.5 py-3"
              >
                <Text className="font-t3-medium text-sm text-danger-foreground">
                  {gt`Could not load threads`}
                </Text>
                <Text className="text-sm text-danger-foreground">{query.error}</Text>
                <View className="mt-2 self-start">
                  <Button
                    size="compact"
                    tone="secondary"
                    label={gt`Try again`}
                    onPress={query.refresh}
                  />
                </View>
              </View>
            )
          }
          ListEmptyComponent={
            initialLoad ? (
              <View className="flex-row items-center gap-2 pt-6">
                <AppActivityIndicator size="small" />
                <Text className="text-sm text-foreground-muted">
                  {gt`Reading from ${{ label }}…`}
                </Text>
              </View>
            ) : query.data === null ? null : (
              <EmptyState
                variant="plain"
                title={gt`No threads on ${{ label }}`}
                detail={gt`Its active threads show up here.`}
              />
            )
          }
          ListFooterComponent={
            query.data?.truncated ? (
              <Text textRole="footnote" className="px-4 pt-3 text-foreground-muted">
                {gt`Showing the newest ${{ count: threads.length }} threads.`}
              </Text>
            ) : null
          }
          refreshControl={
            <RefreshControl
              onRefresh={query.refresh}
              refreshing={query.isPending && !initialLoad}
              tintColorClassName={String("accent-icon")}
            />
          }
          renderItem={({ item, index }) => (
            <View
              className={index === threads.length - 1 ? undefined : "border-b border-separator"}
              style={{
                borderTopLeftRadius: index === 0 ? 20 : 0,
                borderTopRightRadius: index === 0 ? 20 : 0,
                borderBottomLeftRadius: index === threads.length - 1 ? 20 : 0,
                borderBottomRightRadius: index === threads.length - 1 ? 20 : 0,
                overflow: "hidden",
              }}
            >
              <ListRow
                label={item.title || gt`Untitled thread`}
                {...(item.projectTitle === null ? {} : { description: item.projectTitle })}
                {...(item.working
                  ? { detail: gt`Working` }
                  : item.shelf === undefined
                    ? {}
                    : {
                        detail:
                          item.shelf === "settled"
                            ? gt({ context: "thread status" })`Settled`
                            : gt({ context: "thread status" })`Snoozed`,
                      })}
                meta={
                  <Text textRole="footnote" className="text-foreground-tertiary">
                    <RelativeTime timestamp={DateTime.formatIso(item.updatedAt)} />
                  </Text>
                }
                onPress={() => open(item)}
              />
            </View>
          )}
          showsVerticalScrollIndicator={false}
        />
      </ScreenContent>
    </View>
  );
}
