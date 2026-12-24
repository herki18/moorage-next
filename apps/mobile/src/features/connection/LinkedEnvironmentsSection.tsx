import { useGT, plural, part } from "gt-react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { missingLinkedEnvironments } from "@t3tools/client-runtime/linked-thread";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { useFocusEffect } from "@react-navigation/native";
import { AuthAccessReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useState } from "react";
import { AppState, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentCatalog } from "../../connection/catalog";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import { LinkedEnvironmentUnreachable, useAddLinkedMachine } from "./LinkedEnvironmentOffer";
import { LinkedEnvironmentThreadsButton } from "./LinkedEnvironmentThreadsSheet";

const NOTHING_SET_ASIDE: ReadonlySet<EnvironmentId> = new Set();

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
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
  const mayPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(props.environmentId));
  const saved = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.entries);
  const machine = useAddLinkedMachine();
  if (!supported || links.error || !links.data || links.data.links.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  // Asked for here, a machine removed on this device or answered "Not now" is added all the same.
  const addable = mayPair
    ? new Set(
        missingLinkedEnvironments({
          viaEnvironmentId: props.environmentId,
          links: links.data.links,
          saved,
          removed: NOTHING_SET_ASIDE,
          dismissed: NOTHING_SET_ASIDE,
        }).flatMap(({ link, canAdd }) => (canAdd ? [link.environmentId] : [])),
      )
    : NOTHING_SET_ASIDE;
  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Linked from ${{ environment: props.environmentLabel }}`}>
        {links.data.links.map((link) => {
          const health = peerLinkHealth(link, now);
          const status =
            health.kind === "expired"
              ? gt`Expired. Link it again with a new pairing code.`
              : health.kind === "unreachable"
                ? (health.detail ?? gt`Not answering right now.`)
                : health.kind === "failing"
                  ? health.detail
                  : health.expiresInDays !== null
                    ? gt`${plural(
                        { count: health.expiresInDays },
                        {
                          one: part`Expires in ${{ count: health.expiresInDays }} day`,
                          other: part`Expires in ${{ count: health.expiresInDays }} days`,
                        },
                      )}`
                    : gt`Reachable`;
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
            <View key={link.environmentId} className="gap-0.5 p-4">
              <Text className="text-base font-t3-bold text-foreground">{link.label}</Text>
              <Text
                className={
                  health.kind === "reachable" && health.expiresInDays === null
                    ? "text-xs text-foreground-muted"
                    : "text-xs text-danger-foreground"
                }
                numberOfLines={2}
              >
                {status}
              </Text>
              {added ? (
                <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
                  {gt`Added to this device`}
                </Text>
              ) : null}
              {unreachable !== null || showAdd || showRead ? (
                <View className="mt-2 gap-2">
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
            </View>
          );
        })}
      </SettingsSection>
    </View>
  );
}
