import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useAddLinkedEnvironment, type LinkedEnvironmentToAdd } from "../../state/linkedThread";
import { type MissingLinkedMachine, useMissingLinkedMachines } from "../../state/peerLinks";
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
  /** It does not answer the linking environment either, so its threads cannot be read. */
  readonly offline: boolean;
  readonly machine?: LinkedEnvironmentToAdd;
}) {
  const gt = useGT();
  return (
    <View
      accessibilityLiveRegion="polite"
      className="gap-1 rounded-xl border border-danger-border bg-danger px-3 py-2.5"
    >
      <Text className="font-t3-medium text-sm text-danger-foreground">
        {props.offline
          ? gt`${{ machine: props.label }} is not answering`
          : gt`None of ${{ machine: props.label }}'s addresses answer from this device`}
      </Text>
      <Text className="text-sm text-danger-foreground">
        {props.offline ? (
          <T>It may be asleep or off. Wake it, then try again.</T>
        ) : (
          <T>
            It may need an HTTPS or Tailscale address this device can reach. Join a network it is
            on, or give it such an address, and try again.
          </T>
        )}
      </Text>
      {props.machine === undefined || props.offline ? null : (
        <View className="mt-1 self-start">
          <LinkedEnvironmentThreadsButton machine={props.machine} />
        </View>
      )}
    </View>
  );
}

/**
 * The machines an environment of this app links to that this device has not added. The first one
 * not yet answered is offered on a card, and "Not now" shrinks it to a row like the others.
 */
export function LinkedMachines() {
  const gt = useGT();
  const machines = useMissingLinkedMachines();
  const adding = useAddLinkedMachine();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const { state, added } = adding;
  const busy = state.phase === "connecting";
  const offer = added === null ? machines.find((machine) => machine.offered) : undefined;
  const unreachable = (machine: MissingLinkedMachine) =>
    state.phase === "unreachable" && state.environmentId === machine.environmentId ? (
      <LinkedEnvironmentUnreachable label={state.label} offline={state.offline} machine={machine} />
    ) : null;
  const addButton = (machine: MissingLinkedMachine, tone: "primary" | "secondary") => (
    <Button
      size="compact"
      tone={tone}
      label={unreachable(machine) === null ? gt`Add` : gt`Try again`}
      loading={busy && state.environmentId === machine.environmentId}
      disabled={busy}
      onPress={() => void adding.add(machine)}
    />
  );
  const notNow = (machine: MissingLinkedMachine) => {
    void savePreferences({
      transform: (current) => ({
        dismissedLinkedEnvironmentOffers: [
          ...new Set([...(current.dismissedLinkedEnvironmentOffers ?? []), machine.environmentId]),
        ],
      }),
    });
  };
  const rows = machines.filter((machine) => machine !== offer);
  return (
    <>
      {added === null ? null : (
        <View
          accessibilityLiveRegion="polite"
          className="mx-2 mb-3 flex-row items-center gap-2 rounded-xl border border-border-subtle bg-card p-3"
        >
          <Text className="min-w-0 flex-1 text-sm font-t3-bold text-foreground">
            {gt`${{ machine: added.label }} is added to this device`}
          </Text>
          <Button size="compact" tone="text" label={gt`Done`} onPress={adding.clearAdded} />
        </View>
      )}
      {offer === undefined ? null : (
        <View className="mx-2 mb-3 gap-2.5 rounded-xl border border-border-subtle bg-card p-3">
          <Text className="text-sm font-t3-bold text-foreground">
            {gt`${{ machine: offer.label }} is linked to ${{ server: offer.viaLabel }}. Add it to this device?`}
          </Text>
          {unreachable(offer)}
          <View className="flex-row gap-2">
            {addButton(offer, "primary")}
            <Button
              size="compact"
              tone="text"
              label={gt`Not now`}
              disabled={busy}
              onPress={() => notNow(offer)}
            />
          </View>
        </View>
      )}
      {rows.length === 0 ? null : (
        <View className="mx-2 mb-3 gap-3 rounded-xl border border-border-subtle p-3">
          {rows.map((machine) => (
            <View key={machine.environmentId} className="gap-2.5">
              <View className="flex-row flex-wrap items-center gap-2">
                <View className="min-w-24 flex-1">
                  <Text numberOfLines={1} className="text-sm font-t3-medium text-foreground">
                    {machine.label}
                  </Text>
                  <Text className="text-xs text-foreground-muted">{gt`Not on this device`}</Text>
                </View>
                <LinkedEnvironmentThreadsButton machine={machine} />
                {machine.canAdd ? addButton(machine, "secondary") : null}
              </View>
              {unreachable(machine)}
            </View>
          ))}
        </View>
      )}
    </>
  );
}
