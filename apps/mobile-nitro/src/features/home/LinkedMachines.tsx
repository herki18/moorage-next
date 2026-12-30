import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink, openTabDetail } from "../../navigation/rootNavigation.ts";
import {
  type LinkedEnvironmentToAdd,
  type MissingLinkedMachine,
  useAddLinkedEnvironment,
} from "../../state/peerLinks.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { hideToast, impactHaptic, showToast } from "../../ui/uikit.ts";

/**
 * Adds a linked machine and follows up on the outcome: a machine that needs a code of the user's
 * own opens the add-environment screen with what is known about it filled in.
 */
export function useAddLinkedMachine(sidebarPane: boolean) {
  const { state, add } = useAddLinkedEnvironment();
  const addMachine = async (machine: LinkedEnvironmentToAdd) => {
    const outcome = await add(machine);
    if (outcome?.type === "connected") {
      impactHaptic();
      showToast({
        message: mNow(msg`${{ machine: machine.label }} is added to this device`),
        actionTitle: "",
        inSidebar: sidebarPane,
        onAction: () => {},
        onDismiss: () => {},
      });
      setTimeout(() => hideToast(), 2_500);
    } else if (outcome?.type === "manual") {
      openAppLink({
        kind: "settings",
        screen:
          outcome.host === null
            ? { name: "AddEnvironment" }
            : { name: "AddEnvironment", pairingUrl: outcome.host },
      });
    }
  };
  return { state, add: addMachine };
}

/**
 * apps/mobile's LinkedMachines: the machines an environment of this app links to that this device
 * has not added. The first one not yet answered is offered on a card, and "Not now" shrinks it to
 * a row like the others.
 */
export function LinkedMachines(props: {
  readonly machines: ReadonlyArray<MissingLinkedMachine>;
  readonly sidebarPane: boolean;
}) {
  const { machines } = props;
  const theme = useTheme();
  const m = useMessages();
  const { state, add } = useAddLinkedMachine(props.sidebarPane);
  const busy = state.phase === "connecting";
  const offer = machines.find((machine) => machine.offered);
  const rows = machines.filter((machine) => machine !== offer);
  const notNow = (machine: MissingLinkedMachine) => {
    const dismissed = readPreferences().dismissedLinkedEnvironmentOffers;
    void savePreferences({
      dismissedLinkedEnvironmentOffers: [...new Set([...dismissed, machine.environmentId])],
    });
  };
  const unreachable = (machine: MissingLinkedMachine) =>
    state.phase === "unreachable" && state.environmentId === machine.environmentId ? state : null;
  const addButton = (machine: MissingLinkedMachine, primary: boolean) => (
    <Button
      compact
      {...(primary ? { tone: "primary" as const } : {})}
      label={
        busy && state.environmentId === machine.environmentId
          ? m(msg("Adding…"))
          : unreachable(machine) === null
            ? m(msg("Add"))
            : m(msg("Try again"))
      }
      disabled={busy}
      onPress={() => void add(machine)}
    />
  );
  const failure = (machine: MissingLinkedMachine) => {
    const reason = unreachable(machine);
    return reason === null ? null : (
      <Unreachable machine={machine} label={reason.label} offline={reason.offline} />
    );
  };
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, gap: 8 }}>
      {offer === undefined ? null : (
        <View
          layout={{ padding: 14, gap: 10, borderWidth: 1 }}
          style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 18 }}
        >
          <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
            {m(
              msg`${{ machine: offer.label }} is linked to ${{ server: offer.viaLabel }}. Add it to this device?`,
            )}
          </Text>
          {failure(offer)}
          <View layout={{ flexDirection: "row", gap: 8 }}>
            {addButton(offer, true)}
            <Button
              compact
              tone="text"
              label={m(msg("Not now"))}
              disabled={busy}
              onPress={() => notNow(offer)}
            />
          </View>
        </View>
      )}
      {rows.map((machine) => (
        <View
          key={machine.environmentId}
          layout={{ padding: 12, gap: 10, borderWidth: 1 }}
          style={{ borderColor: theme.borderSubtle, cornerRadius: 18 }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
                {machine.label}
              </Text>
              <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                {m(msg("Not on this device"))}
              </Text>
            </View>
            <BrowseThreadsButton machine={machine} />
            {machine.canAdd ? addButton(machine, false) : null}
          </View>
          {failure(machine)}
        </View>
      ))}
    </View>
  );
}

export function BrowseThreadsButton({
  machine,
  tab = "Chats",
}: {
  readonly machine: LinkedEnvironmentToAdd;
  /** The tab the list opens in: the one the button is on. */
  readonly tab?: "Chats" | "SettingsTab";
}) {
  const m = useMessages();
  const canRead = useEnvironmentScope(machine.viaEnvironmentId, AuthOrchestrationReadScope);
  return canRead ? (
    <Button
      compact
      label={m(msg("Browse threads"))}
      onPress={() =>
        openTabDetail(tab, "LinkedEnvironmentThreads", {
          viaEnvironmentId: machine.viaEnvironmentId,
          environmentId: machine.environmentId,
          label: machine.label,
        })
      }
    />
  ) : null;
}

/** Why a linked machine could not be added from here; `machine` offers reading its threads instead. */
export function Unreachable(props: {
  readonly machine?: LinkedEnvironmentToAdd;
  readonly label: string;
  readonly offline: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{ padding: 10, gap: 4, borderWidth: 1 }}
      style={{
        background: theme.dangerBackground,
        borderColor: theme.dangerBorder,
        cornerRadius: 12,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.danger} numberOfLines={0}>
        {props.offline
          ? m(msg`${{ machine: props.label }} is not answering`)
          : m(msg`None of ${{ machine: props.label }}'s addresses answer from this device`)}
      </Text>
      <Text fontSize={14} color={theme.danger} numberOfLines={0}>
        {props.offline
          ? m(msg("It may be asleep or off. Wake it, then try again."))
          : m(
              msg(
                "It may need an HTTPS or Tailscale address this device can reach. Join a network it is on, or give it such an address, and try again.",
              ),
            )}
      </Text>
      {props.offline || props.machine === undefined ? null : (
        <View layout={{ flexDirection: "row", marginTop: 4 }}>
          <BrowseThreadsButton machine={props.machine} />
        </View>
      )}
    </View>
  );
}
