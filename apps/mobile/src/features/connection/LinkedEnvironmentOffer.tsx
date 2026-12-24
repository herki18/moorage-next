import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAddLinkedEnvironment, type LinkedEnvironmentToAdd } from "../../state/linkedThread";
import { useLinkedEnvironmentOffers } from "../../state/peerLinks";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { LinkedEnvironmentThreadsButton } from "./LinkedEnvironmentThreadsSheet";

/**
 * Adds a linked machine and follows up on the outcome: a machine that needs a code of the user's
 * own opens the add-environment screen with what is known about it filled in.
 */
export function useAddLinkedMachine() {
  const navigation = useNavigation();
  const { state, add } = useAddLinkedEnvironment();
  const [added, setAdded] = useState<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  } | null>(null);
  const addMachine = async (machine: LinkedEnvironmentToAdd) => {
    const outcome = await add(machine);
    if (outcome?.type === "connected") {
      setAdded({ environmentId: machine.environmentId, label: machine.label });
      // Best effort: devices without a haptics engine reject.
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } else if (outcome?.type === "manual") {
      navigation.navigate("ConnectionsNew", { linked: machine.environmentId });
    }
  };
  return { state, added, clearAdded: () => setAdded(null), add: addMachine };
}

/**
 * Why a linked machine could not be added from here, in place of a silent failure. With `machine`,
 * it offers reading the machine's threads through the environment that links to it instead.
 */
export function LinkedEnvironmentUnreachable(props: {
  readonly label: string;
  readonly machine?: LinkedEnvironmentToAdd;
}) {
  const gt = useGT();
  return (
    <View
      accessibilityLiveRegion="polite"
      className="gap-1 rounded-xl border border-danger-border bg-danger px-3 py-2.5"
    >
      <Text className="font-t3-medium text-sm text-danger-foreground">
        {gt`None of ${{ machine: props.label }}'s addresses answer from this device`}
      </Text>
      <Text className="text-sm text-danger-foreground">
        <T>
          It may need an HTTPS or Tailscale address this device can reach. Join a network it is on,
          or give it such an address, and try again.
        </T>
      </Text>
      {props.machine === undefined ? null : (
        <View className="mt-1 self-start">
          <LinkedEnvironmentThreadsButton machine={props.machine} />
        </View>
      )}
    </View>
  );
}

/**
 * Offers, one at a time, a machine an environment of this app links to with full access and this
 * device has not added. "Not now" stops offering that machine on this device.
 */
export function LinkedEnvironmentOfferCard() {
  const gt = useGT();
  const offers = useLinkedEnvironmentOffers();
  const machine = useAddLinkedMachine();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  if (machine.added !== null) {
    return (
      <View
        accessibilityLiveRegion="polite"
        className="mx-2 mb-3 flex-row items-center gap-2 rounded-xl border border-border-subtle bg-card p-3"
      >
        <Text className="min-w-0 flex-1 text-sm font-t3-bold text-foreground">
          {gt`${{ machine: machine.added.label }} is added to this device`}
        </Text>
        <Button size="compact" tone="text" label={gt`Done`} onPress={machine.clearAdded} />
      </View>
    );
  }
  const offer = offers[0];
  if (offer === undefined) return null;
  const connecting = machine.state.phase === "connecting";
  const unreachable =
    machine.state.phase === "unreachable" && machine.state.environmentId === offer.environmentId
      ? machine.state
      : null;
  const notNow = () => {
    void savePreferences({
      transform: (current) => ({
        dismissedLinkedEnvironmentOffers: [
          ...new Set([...(current.dismissedLinkedEnvironmentOffers ?? []), offer.environmentId]),
        ],
      }),
    });
  };
  return (
    <View className="mx-2 mb-3 gap-2.5 rounded-xl border border-border-subtle bg-card p-3">
      <Text className="text-sm font-t3-bold text-foreground">
        {gt`${{ machine: offer.label }} is linked to ${{ server: offer.viaLabel }}. Add it to this device?`}
      </Text>
      {unreachable === null ? null : (
        <LinkedEnvironmentUnreachable label={unreachable.label} machine={offer} />
      )}
      <View className="flex-row gap-2">
        <Button
          size="compact"
          tone="primary"
          label={unreachable === null ? gt`Add` : gt`Try again`}
          loading={connecting}
          onPress={() => void machine.add(offer)}
        />
        <Button
          size="compact"
          tone="text"
          label={gt`Not now`}
          disabled={connecting}
          onPress={notNow}
        />
      </View>
    </View>
  );
}
