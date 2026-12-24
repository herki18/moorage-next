import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink, openTabDetail } from "../../navigation/rootNavigation.ts";
import { type LinkedEnvironmentOffer, useAddLinkedEnvironment } from "../../state/peerLinks.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { hideToast, impactHaptic, showToast } from "../../ui/uikit.ts";

/**
 * apps/mobile's LinkedEnvironmentOfferCard: a machine an environment of this app links to with
 * full access and this device has not added. "Not now" stops offering it on this device.
 */
export function LinkedEnvironmentOfferCard(props: {
  readonly offer: LinkedEnvironmentOffer;
  readonly sidebarPane: boolean;
}) {
  const { offer } = props;
  const theme = useTheme();
  const m = useMessages();
  const { state, add } = useAddLinkedEnvironment();
  const canReadThreads = useEnvironmentScope(offer.viaEnvironmentId, AuthOrchestrationReadScope);
  const connecting = state.phase === "connecting";
  const unreachable =
    state.phase === "unreachable" && state.environmentId === offer.environmentId ? state : null;
  const addMachine = async () => {
    const outcome = await add(offer);
    if (outcome?.type === "connected") {
      impactHaptic();
      showToast({
        message: mNow(msg`${{ machine: offer.label }} is added to this device`),
        actionTitle: "",
        inSidebar: props.sidebarPane,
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
  const notNow = () => {
    const dismissed = readPreferences().dismissedLinkedEnvironmentOffers;
    void savePreferences({
      dismissedLinkedEnvironmentOffers: [...new Set([...dismissed, offer.environmentId])],
    });
  };
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}>
      <View
        layout={{ padding: 14, gap: 10, borderWidth: 1 }}
        style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 18 }}
      >
        <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {m(
            msg`${{ machine: offer.label }} is linked to ${{ server: offer.viaLabel }}. Add it to this device?`,
          )}
        </Text>
        {unreachable === null ? null : (
          <View
            layout={{ padding: 10, gap: 4, borderWidth: 1 }}
            style={{
              background: theme.dangerBackground,
              borderColor: theme.dangerBorder,
              cornerRadius: 12,
            }}
          >
            <Text fontSize={14} fontWeight="medium" color={theme.danger} numberOfLines={0}>
              {m(
                msg`None of ${{ machine: unreachable.label }}'s addresses answer from this device`,
              )}
            </Text>
            <Text fontSize={14} color={theme.danger} numberOfLines={0}>
              {m(
                msg(
                  "It may need an HTTPS or Tailscale address this device can reach. Join a network it is on, or give it such an address, and try again.",
                ),
              )}
            </Text>
            {canReadThreads ? (
              <View layout={{ flexDirection: "row", marginTop: 4 }}>
                <Button
                  compact
                  label={m(msg("Browse threads"))}
                  onPress={() =>
                    openTabDetail("Chats", "LinkedEnvironmentThreads", {
                      viaEnvironmentId: offer.viaEnvironmentId,
                      environmentId: offer.environmentId,
                      label: offer.label,
                    })
                  }
                />
              </View>
            ) : null}
          </View>
        )}
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Button
            compact
            tone="primary"
            label={
              connecting
                ? m(msg("Adding…"))
                : unreachable === null
                  ? m(msg("Add"))
                  : m(msg("Try again"))
            }
            disabled={connecting}
            onPress={() => void addMachine()}
          />
          <Button
            compact
            tone="text"
            label={m(msg("Not now"))}
            disabled={connecting}
            onPress={notNow}
          />
        </View>
      </View>
    </View>
  );
}
