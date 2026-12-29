import { useAtomValue } from "@effect/atom-react";
import {
  type LinkDraft,
  peerLinkStatusText,
  renewLinkDraft,
} from "@t3tools/client-runtime/link-form";
import { linkedEnvironmentsUnavailable } from "@t3tools/client-runtime/link-request";
import { missingLinkedEnvironments } from "@t3tools/client-runtime/linked-thread";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { linkDraftAtom } from "../../state/linkDraft.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem } from "../../ui/typography.ts";
import { alert, confirm, showAlert } from "../../ui/uikit.ts";
import { BrowseThreadsButton, Unreachable, useAddLinkedMachine } from "../home/LinkedMachines.tsx";
import { accessLabel } from "../thread/LinkRequestCard.tsx";
import { Note, SettingsPage } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

interface SectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

/** The machines an environment's agents can work on, with what each link needs. */
export function LinkedEnvironmentsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["LinkedEnvironments"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const unavailable = linkedEnvironmentsUnavailable(
    {
      saved: presentation !== null,
      connected: presentation?.connection.phase === "connected",
      canRead,
      config,
    },
    m,
  );
  return (
    <SettingsPage>
      {presentation !== null && unavailable === null ? (
        <LinkedEnvironments
          environmentId={environmentId}
          environmentLabel={presentation.entry.target.label}
        />
      ) : (
        <Note>{unavailable ?? ""}</Note>
      )}
    </SettingsPage>
  );
}

const NOTHING_SET_ASIDE: ReadonlySet<EnvironmentId> = new Set();

const startOfMinute = (nowMs: number) => nowMs - (nowMs % 60_000);

function LinkedEnvironments({ environmentId, environmentLabel }: SectionProps) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const listAtom = peerLinkEnvironment.list({ environmentId, input: {} });
  const result = useAtomValue(listAtom);
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? null;
  const known = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const mayPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(environmentId));
  const canReadThreads = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const machine = useAddLinkedMachine(false);
  const [forgetting, setForgetting] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const now = DateTime.makeUnsafe(useSecondClock(true, startOfMinute));
  // Asked for here, a machine removed on this device or answered "Not now" is added all the same.
  const addable = mayPair
    ? new Set(
        missingLinkedEnvironments({
          viaEnvironmentId: environmentId,
          links: links ?? [],
          saved: known,
          removed: NOTHING_SET_ASIDE,
          dismissed: NOTHING_SET_ASIDE,
        }).flatMap(({ link, canAdd }) => (canAdd ? [link.environmentId] : [])),
      )
    : NOTHING_SET_ASIDE;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const shown = focused && foreground;
  // Links change outside this client and are not pushed, so showing the page asks again.
  useEffect(() => {
    if (shown && !appAtomRegistry.get(listAtom).waiting) appAtomRegistry.refresh(listAtom);
  }, [shown, listAtom]);

  const openForm = (draft: LinkDraft | null) => {
    if (draft !== null) appAtomRegistry.set(linkDraftAtom(environmentId), draft);
    // Connect hosts are listed only once something asked for them, so ask on open.
    const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
    if (discovery.environments.size === 0 && !discovery.refreshing) {
      void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
        reportFailure: false,
      });
    }
    navigation.push("LinkEnvironment", { environmentId });
  };
  const forget = async (link: PeerLinkSummary) => {
    const confirmed = await confirm({
      title: m(msg`Forget ${{ label: link.label }}?`),
      message: m(msg`Agents on ${{ environment: environmentLabel }} stop working there.`),
      confirmText: m(msg("Forget")),
      destructive: true,
    });
    if (!confirmed) return;
    setForgetting((ids) => new Set(ids).add(link.environmentId));
    const unlinked = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.unlink,
      { environmentId, input: { environmentId: link.environmentId } },
      { reportFailure: false },
    );
    setForgetting((ids) => new Set([...ids].filter((id) => id !== link.environmentId)));
    if (unlinked._tag === "Success") {
      if (unlinked.value.removed && unlinked.value.endedThere !== true) {
        alert(
          mNow(msg`${{ label: link.label }} did not answer`),
          mNow(
            msg`Revoke "T3 Code · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
          ),
        );
      }
    } else if (!isAtomCommandInterrupted(unlinked)) {
      alert(mNow(msg("Could not forget the link")), atomCommandFailureMessage(unlinked, mNow));
    }
  };
  const open = async (link: PeerLinkSummary, status: string) => {
    const actions = [
      ...(canLink
        ? [
            {
              title: m(msg("Link again")),
              run: () => openForm(renewLinkDraft(link, known.has(link.environmentId))),
            },
          ]
        : []),
      ...(canUnlink
        ? [{ title: m(msg("Forget")), style: "destructive" as const, run: () => void forget(link) }]
        : []),
    ];
    const choice = await showAlert(
      link.label,
      [`${accessLabel(link.access, m)} · ${status}`, ...link.urls].join("\n"),
      [{ title: m(msg("Close")), style: "cancel" }, ...actions],
    );
    actions[choice - 1]?.run();
  };

  return (
    <GroupedSection
      separated
      footer={m(msg`Agents on ${{ environment: environmentLabel }} can work with threads there.`)}
    >
      {result._tag === "Failure" ? (
        <ProblemRow
          key="problem"
          title={m(msg("Could not load linked environments"))}
          reason={atomCommandFailureMessage(result, m)}
        />
      ) : links === null ? (
        <GroupedRow key="loading" title={m(msg("Loading linked environments…"))} disabled />
      ) : null}
      {(links ?? []).map((link) => {
        const health = peerLinkHealth(link, now);
        const status = peerLinkStatusText(health, m);
        const healthy = health.kind === "reachable" && health.expiresInDays === null;
        const linked = {
          viaEnvironmentId: environmentId,
          environmentId: link.environmentId,
          label: link.label,
        };
        const { state } = machine;
        const adding = state.phase === "connecting";
        const unreachable =
          state.phase === "unreachable" && state.environmentId === link.environmentId
            ? state
            : null;
        const showAdd = addable.has(link.environmentId);
        const showRead = canReadThreads && health.kind !== "expired";
        return (
          <View key={link.environmentId}>
            <GroupedRow
              icon="link"
              title={link.label}
              subtitle={status}
              subtitleLines={1}
              {...(healthy ? {} : { subtitleColor: theme.danger })}
              disabled={forgetting.has(link.environmentId)}
              chevron
              onPress={() => void open(link, status)}
            />
            {unreachable !== null || showAdd || showRead ? (
              <View
                layout={{
                  gap: 8,
                  paddingLeft: rem(3.25),
                  paddingRight: rem(1),
                  paddingBottom: rem(0.75),
                }}
              >
                {unreachable === null ? null : (
                  <Unreachable label={unreachable.label} offline={unreachable.offline} />
                )}
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {showAdd ? (
                    <Button
                      compact
                      label={
                        adding && state.environmentId === link.environmentId
                          ? m(msg("Adding…"))
                          : m(msg("Add to this device"))
                      }
                      disabled={adding}
                      onPress={() => void machine.add(linked)}
                    />
                  ) : null}
                  {showRead ? <BrowseThreadsButton machine={linked} tab="SettingsTab" /> : null}
                </View>
              </View>
            ) : null}
          </View>
        );
      })}
      {canLink ? (
        <GroupedRow
          key="link"
          icon="plus"
          title={m(msg("Link an environment"))}
          chevron
          onPress={() => openForm(null)}
        />
      ) : null}
    </GroupedSection>
  );
}
