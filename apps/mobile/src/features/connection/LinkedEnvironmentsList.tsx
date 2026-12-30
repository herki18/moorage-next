import { useGT, useMessages } from "gt-react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type LinkDraft,
  peerLinkStatusText,
  renewLinkDraft,
} from "@t3tools/client-runtime/link-form";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { missingLinkedEnvironments } from "@t3tools/client-runtime/linked-thread";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { LegendList } from "@legendapp/list/react-native";
import { useFocusEffect } from "@react-navigation/native";
import { AuthAccessReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { useScreenScrollBottomInset } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { ProblemRow } from "../settings/components/ProblemRow";
import { accessLabel, LINK_SYMBOL } from "../threads/LinkRequestCard";
import { LinkedEnvironmentUnreachable, useAddLinkedMachine } from "./LinkedEnvironmentOffer";
import { LinkedEnvironmentThreadsButton } from "./LinkedEnvironmentThreadsSheet";

const NOTHING_SET_ASIDE: ReadonlySet<EnvironmentId> = new Set();

type ListItem =
  | { readonly kind: "add" | "loading" }
  | { readonly kind: "problem"; readonly reason: string }
  | { readonly kind: "link"; readonly link: PeerLinkSummary };

/** The machines `environmentId`'s agents can work on, with what each link needs. */
export function LinkedEnvironmentsList(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Opens the link form, on a link to renew or empty. */
  readonly onLink: (draft: LinkDraft | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const screenInset = useScreenScrollBottomInset();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const canReadThreads = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(props.environmentId));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(props.environmentId));
  const mayPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(props.environmentId));
  const machine = useAddLinkedMachine();
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, {
    label: "unlink environment",
    reportFailure: false,
  });
  const [forgetting, setForgetting] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const known = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  if (!supported) return null;
  const now = DateTime.makeUnsafe(nowMs);
  // Asked for here, a machine removed on this device or answered "Not now" is added all the same.
  const addable = mayPair
    ? new Set(
        missingLinkedEnvironments({
          viaEnvironmentId: props.environmentId,
          links: links.data?.links ?? [],
          saved: known,
          removed: NOTHING_SET_ASIDE,
          dismissed: NOTHING_SET_ASIDE,
        }).flatMap(({ link, canAdd }) => (canAdd ? [link.environmentId] : [])),
      )
    : NOTHING_SET_ASIDE;

  const forget = async (link: PeerLinkSummary) => {
    setForgetting((ids) => new Set(ids).add(link.environmentId));
    const result = await unlink({
      environmentId: props.environmentId,
      input: { environmentId: link.environmentId },
    });
    setForgetting((ids) => new Set([...ids].filter((id) => id !== link.environmentId)));
    if (result._tag === "Success") {
      if (result.value.removed && result.value.endedThere !== true) {
        Dialog.alert(
          gt`${{ label: link.label }} did not answer`,
          gt`Revoke "T3 Code · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
        );
      }
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not forget the link`, atomCommandFailureMessage(result, m));
    }
  };
  const confirmForget = (link: PeerLinkSummary) =>
    void Dialog.confirm({
      title: gt`Forget ${{ label: link.label }}?`,
      message: gt`Agents on ${{ environment: props.environmentLabel }} stop working there.`,
      confirmText: gt`Forget`,
      destructive: true,
      onConfirm: () => void forget(link),
    });
  const open = (link: PeerLinkSummary, status: string) =>
    Dialog.alert(
      link.label,
      [`${accessLabel(link.access, m)} · ${status}`, ...link.urls].join("\n"),
      [
        { text: gt`Close`, style: "cancel" },
        ...(canLink
          ? [
              {
                text: gt`Link again`,
                onPress: () => props.onLink(renewLinkDraft(link, known.has(link.environmentId))),
              },
            ]
          : []),
        ...(canUnlink
          ? [
              {
                text: gt`Forget`,
                style: "destructive" as const,
                onPress: () => confirmForget(link),
              },
            ]
          : []),
      ],
    );

  const items: ReadonlyArray<ListItem> = [
    ...(canLink ? [{ kind: "add" } as const] : []),
    ...(links.error
      ? [{ kind: "problem", reason: links.error } as const]
      : links.data === null
        ? [{ kind: "loading" } as const]
        : links.data.links.map((link) => ({ kind: "link", link }) as const)),
  ];
  const renderItem = ({ item, index }: { readonly item: ListItem; readonly index: number }) => (
    <View
      className="overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: index === 0 ? LIST_SECTION_RADIUS : 0,
        borderTopRightRadius: index === 0 ? LIST_SECTION_RADIUS : 0,
        borderBottomLeftRadius: index === items.length - 1 ? LIST_SECTION_RADIUS : 0,
        borderBottomRightRadius: index === items.length - 1 ? LIST_SECTION_RADIUS : 0,
      }}
    >
      {index > 0 ? (
        <View className="ml-4 bg-border-subtle" style={{ height: StyleSheet.hairlineWidth }} />
      ) : null}
      {row(item)}
    </View>
  );
  const row = (item: ListItem) => {
    switch (item.kind) {
      case "add":
        return (
          <ListRow icon="plus" label={gt`Link an environment`} onPress={() => props.onLink(null)} />
        );
      case "problem":
        return <ProblemRow title={gt`Could not load linked environments`} reason={item.reason} />;
      case "loading":
        return (
          <ListActionRow
            label={gt`Loading linked environments…`}
            loading
            onPress={() => undefined}
          />
        );
      case "link": {
        const { link } = item;
        const health = peerLinkHealth(link, now);
        const status = peerLinkStatusText(health, m);
        const healthy = health.kind === "reachable" && health.expiresInDays === null;
        const linked = {
          viaEnvironmentId: props.environmentId,
          environmentId: link.environmentId,
          label: link.label,
        };
        const added = machine.added?.environmentId === link.environmentId;
        const unreachable =
          !added &&
          machine.state.phase === "unreachable" &&
          machine.state.environmentId === link.environmentId
            ? machine.state
            : null;
        const showAdd = !added && addable.has(link.environmentId);
        const showRead = canReadThreads && health.kind !== "expired";
        return (
          <>
            <ListRow
              icon={LINK_SYMBOL}
              label={link.label}
              oneLine
              disabled={forgetting.has(link.environmentId)}
              {...(healthy ? { description: status } : { problem: status })}
              onPress={() => open(link, status)}
            />
            {added || unreachable !== null || showAdd || showRead ? (
              <View className="gap-2 pb-3 pl-13 pr-4">
                {added ? (
                  <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
                    {gt`Added to this device`}
                  </Text>
                ) : null}
                {unreachable === null ? null : (
                  <LinkedEnvironmentUnreachable
                    label={unreachable.label}
                    offline={unreachable.offline}
                  />
                )}
                <View className="flex-row flex-wrap gap-2">
                  {showAdd ? (
                    <Button
                      size="compact"
                      label={gt`Add to this device`}
                      loading={
                        machine.state.phase === "connecting" &&
                        machine.state.environmentId === link.environmentId
                      }
                      disabled={machine.state.phase === "connecting"}
                      onPress={() => void machine.add(linked)}
                    />
                  ) : null}
                  {showRead ? <LinkedEnvironmentThreadsButton machine={linked} /> : null}
                </View>
              </View>
            ) : null}
          </>
        );
      }
    }
  };

  // A machine that links to its short-lived VMs has thousands of links.
  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 16,
        paddingBottom: Math.max(insets.bottom, 18) + 18 + screenInset,
      }}
      data={items}
      extraData={{
        nowMs,
        forgetting,
        count: items.length,
        // What our buttons under a link show; the list draws a row again only when this changes.
        adding: machine.state,
        added: machine.added,
        addable,
        canReadThreads,
      }}
      estimatedItemSize={mayPair || canReadThreads ? 112 : 66}
      recycleItems
      keyExtractor={(item) => (item.kind === "link" ? item.link.environmentId : item.kind)}
      renderItem={renderItem}
      ListFooterComponent={
        <Text textRole="footnote" className="px-4 pt-2 text-foreground-muted">
          {gt`Agents on ${{ environment: props.environmentLabel }} can work with threads there.`}
        </Text>
      }
    />
  );
}
