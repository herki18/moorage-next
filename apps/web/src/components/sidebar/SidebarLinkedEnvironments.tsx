import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  type LinkedEnvironmentConnection,
  missingLinkedEnvironments,
} from "@t3tools/client-runtime/linked-thread";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { Link2Icon, MonitorIcon, PlugIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useAddLinkedEnvironment, useUnreachableCopy } from "../../hooks/useAddLinkedEnvironment";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePrimaryEnvironment } from "../../state/environments";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { textDirection } from "../../textDirection";
import { openLinkedThreads, useCanBrowseLinkedThreads } from "../LinkedThreadsDialog";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";

const DISMISSED_KEY = "t3code:linked-environment-offers-dismissed";
const DismissedEnvironmentIds = Schema.Array(EnvironmentId);

type Unreachable = Extract<LinkedEnvironmentConnection, { readonly type: "unreachable" }>;

// Outlives the phone's sidebar sheet, so the reason is still there when it opens again.
const unreachableAtom = Atom.make<ReadonlyMap<EnvironmentId, Unreachable>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("sidebar-linked-environments:unreachable"),
);

/** Machines the primary environment links to that this device has not added. */
export const SidebarLinkedEnvironments = memo(function SidebarLinkedEnvironments() {
  const primary = usePrimaryEnvironment();
  if (primary === null || primary.connection.phase !== "connected") return null;
  return <Permitted viaEnvironmentId={primary.environmentId} via={primary.label} />;
});

type ViaProps = { readonly viaEnvironmentId: EnvironmentId; readonly via: string };

function Permitted(props: ViaProps) {
  const offersLinks = useAtomValue(offersLinkedEnvironmentsAtom(props.viaEnvironmentId));
  const canRead = useEnvironmentScope(props.viaEnvironmentId, AuthAccessReadScope);
  return offersLinks && canRead ? <LinkedEnvironments {...props} /> : null;
}

function LinkedEnvironments({ viaEnvironmentId, via }: ViaProps) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const links = useEnvironmentQuery(
    peerLinkEnvironment.list({ environmentId: viaEnvironmentId, input: { storedOnly: true } }),
  );
  // Only from the stored links: the Settings list contacts every linked machine, which here would
  // happen each time the window is shown. Add and Browse contact one.
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments-stored:${viaEnvironmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const saved = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const removed = useAtomValue(environmentCatalog.removedEnvironmentIdsValueAtom);
  const canPair = useAtomValue(peerLinkEnvironment.pairClient.permissionAtom(viaEnvironmentId));
  const canBrowse = useCanBrowseLinkedThreads(viaEnvironmentId);
  const [dismissed, setDismissed] = useLocalStorage(DISMISSED_KEY, [], DismissedEnvironmentIds);
  const [unreachable, setUnreachable] = useAtom(unreachableAtom);
  const setReason = (environmentId: EnvironmentId, reason: Unreachable | null) =>
    setUnreachable((current) => {
      const next = new Map(current);
      if (reason === null) next.delete(environmentId);
      else next.set(environmentId, reason);
      return next;
    });
  // The sheet covers the page on a phone, so it closes with whatever opens there.
  const leaveSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };
  const addLinked = useAddLinkedEnvironment(viaEnvironmentId, {
    onUnreachable: setReason,
    onLeave: leaveSidebar,
  });

  const missing = missingLinkedEnvironments({
    viaEnvironmentId,
    links: links.data?.links ?? [],
    saved,
    removed,
    dismissed: new Set(dismissed),
  }).filter((machine) => canBrowse || (canPair && machine.canAdd));
  const failed = missing.filter(({ link }) => unreachable.has(link.environmentId));
  const settled = missing.filter(({ link }) => !unreachable.has(link.environmentId));
  const offered = canPair ? settled.filter((machine) => machine.offered) : [];
  const listed = settled.filter((machine) => !offered.includes(machine));
  if (missing.length === 0) return null;

  const notNow = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    setDismissed((current) => [...new Set([...current, ...environmentIds])]);
    for (const environmentId of environmentIds) setReason(environmentId, null);
  };
  const browse = (link: PeerLinkSummary) =>
    openLinkedThreads({
      viaEnvironmentId,
      environmentId: link.environmentId,
      label: link.label,
      onOpenThread: leaveSidebar,
    });
  const addButton = (link: PeerLinkSummary, retry = false) => {
    const adding = addLinked.isAdding(link.environmentId);
    return (
      <Button
        size="micro"
        variant="outline"
        disabled={adding}
        aria-label={retry ? undefined : gt`Add ${{ label: link.label }} to this device`}
        onClick={() =>
          void addLinked
            .add({
              environmentId: link.environmentId,
              label: link.label,
              host: link.urls[0] ?? null,
            })
            .then((outcome) => {
              if (outcome !== null && outcome.type !== "unreachable") {
                setReason(link.environmentId, null);
              }
            })
        }
      >
        {adding ? <Spinner /> : null}
        {retry ? gt`Try again` : gt({ context: "verb, adds a linked machine to this device" })`Add`}
      </Button>
    );
  };
  return (
    <>
      {failed.map(({ link }) => (
        <UnreachableNotice
          key={link.environmentId}
          reason={unreachable.get(link.environmentId)!}
          onNotNow={() => notNow([link.environmentId])}
          onBrowse={canBrowse ? () => browse(link) : null}
          retry={addButton(link, true)}
        />
      ))}
      {offered.length === 0 ? null : (
        <OfferCard
          via={via}
          links={offered.map((machine) => machine.link)}
          onNotNow={() => notNow(offered.map(({ link }) => link.environmentId))}
          addButton={addButton}
        />
      )}
      {listed.length === 0 ? null : (
        <SidebarMenu aria-label={gt`Linked machines not on this device`}>
          {listed.map(({ link, canAdd }) => (
            <SidebarMenuItem key={link.environmentId}>
              <div className="flex items-center gap-1">
                <SidebarMenuButton
                  size="lg"
                  disabled={!canBrowse}
                  aria-label={gt`${{ label: link.label }} is not on this device. Browse its threads`}
                  onClick={() => browse(link)}
                >
                  <MonitorIcon />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span
                      className="truncate text-sidebar-foreground"
                      dir={textDirection(link.label)}
                    >
                      {link.label}
                    </span>
                    <span className="truncate text-2xs font-normal">
                      <T>Not on this device</T>
                    </span>
                  </span>
                </SidebarMenuButton>
                {canPair && canAdd ? addButton(link) : null}
              </div>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      )}
    </>
  );
}

function OfferCard({
  via,
  links,
  onNotNow,
  addButton,
}: {
  readonly via: string;
  readonly links: ReadonlyArray<PeerLinkSummary>;
  readonly onNotNow: () => void;
  readonly addButton: (link: PeerLinkSummary) => ReactNode;
}) {
  const gt = useGT();
  const only = links.length === 1 ? links[0]! : null;
  return (
    <Alert variant="sidebar" role="status">
      <Link2Icon />
      <AlertTitle>
        <span className="wrap-anywhere">
          {only === null
            ? gt`${{ count: links.length }} machines are linked to ${{ via }}`
            : gt`${{ label: only.label }} is linked to ${{ via }}`}
        </span>
      </AlertTitle>
      <AlertDescription>
        {only === null ? (
          <>
            <T>Add them to this device?</T>
            <ul className="mt-1 flex flex-col gap-1">
              {links.map((link) => (
                <li key={link.environmentId} className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{link.label}</span>
                  {addButton(link)}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <T>Add it to this device?</T>
        )}
      </AlertDescription>
      <AlertAction>
        <Button size="micro" variant="ghost" onClick={onNotNow}>
          <T>Not now</T>
        </Button>
        {only === null ? null : addButton(only)}
      </AlertAction>
    </Alert>
  );
}

function UnreachableNotice({
  reason,
  onNotNow,
  onBrowse,
  retry,
}: {
  readonly reason: Unreachable;
  readonly onNotNow: () => void;
  /** Null when its threads cannot be read here. */
  readonly onBrowse: (() => void) | null;
  readonly retry: ReactNode;
}) {
  const copy = useUnreachableCopy()(reason);
  return (
    <Alert variant="sidebar" role="status">
      <PlugIcon />
      <AlertTitle>
        <span className="wrap-anywhere">{copy.title}</span>
      </AlertTitle>
      <AlertDescription>{copy.description}</AlertDescription>
      <AlertAction>
        <Button size="micro" variant="ghost" onClick={onNotNow}>
          <T>Not now</T>
        </Button>
        {/* Only this device lacks a route: the linking environment may still read its threads. */}
        {onBrowse === null || reason.offline ? null : (
          <Button size="micro" variant="outline" onClick={onBrowse}>
            <T>Browse threads</T>
          </Button>
        )}
        {retry}
      </AlertAction>
    </Alert>
  );
}
