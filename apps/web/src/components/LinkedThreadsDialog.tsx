import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { ListIcon, MessageSquareIcon } from "lucide-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironment } from "~/state/environments";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { textDirection } from "~/textDirection";
import { DialogWindow } from "./DialogWindow";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { DiscoveryList, DiscoveryListRow } from "./ui/discovery-list";
import { RefreshIcon } from "./ui/refresh-icon";
import { Spinner } from "./ui/spinner";

/** A machine `viaEnvironmentId` links to, whose threads this client reads through that link. */
export interface LinkedThreadsRequest {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Runs before a picked thread opens, for a caller that would cover it. */
  readonly onOpenThread?: () => void;
}

const linkedThreadsRequestAtom = Atom.make<LinkedThreadsRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("linked-threads-dialog"),
);

export function openLinkedThreads(request: LinkedThreadsRequest): void {
  appAtomRegistry.set(linkedThreadsRequestAtom, request);
}

function closeLinkedThreads(): void {
  appAtomRegistry.set(linkedThreadsRequestAtom, null);
}

/** Whether this client may read a linked machine's threads through `viaEnvironmentId`. */
export function useCanBrowseLinkedThreads(viaEnvironmentId: EnvironmentId): boolean {
  return useEnvironmentScope(viaEnvironmentId, AuthOrchestrationReadScope);
}

export function BrowseLinkedThreadsButton(props: LinkedThreadsRequest) {
  const gt = useGT();
  return (
    <Button size="xs" variant="outline" onClick={() => openLinkedThreads(props)}>
      <ListIcon className="size-3" />
      {gt`Browse threads`}
    </Button>
  );
}

/** Hosted once at the root, so a toast can open it as well as Settings. */
export function LinkedThreadsDialogHost() {
  const request = useAtomValue(linkedThreadsRequestAtom);
  if (request === null) return null;
  return (
    <DialogWindow
      key={`${request.viaEnvironmentId}:${request.environmentId}`}
      onWindowClosed={closeLinkedThreads}
    >
      <LinkedThreadsDialog request={request} />
    </DialogWindow>
  );
}

function LinkedThreadsDialog({ request }: { readonly request: LinkedThreadsRequest }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const nowMs = Date.parse(useNowMinute());
  const via = useEnvironment(request.viaEnvironmentId);
  // Read once on open: listing goes over the link to the machine, so it is never polled.
  const threads = useEnvironmentQuery(
    peerLinkEnvironment.threads({
      environmentId: request.viaEnvironmentId,
      input: { environmentId: request.environmentId },
    }),
    m,
  );
  const list = threads.data?.threads ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeLinkedThreads();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle dir={textDirection(request.label)}>
            {gt`Threads on ${{ label: request.label }}`}
          </DialogTitle>
          <DialogDescription>
            {via === null
              ? gt`Read through a linked server. Threads open read-only.`
              : gt`Read through ${{ via: via.label }}. Threads open read-only.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            {threads.error ? (
              <div role="alert" className="space-y-1 text-sm">
                <p className="font-medium text-foreground">{gt`Could not load threads`}</p>
                <p className="text-muted-foreground">{threads.error}</p>
              </div>
            ) : null}
            {threads.data === null ? (
              threads.error ? null : (
                <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner size="xs" />
                  {gt`Loading threads…`}
                </p>
              )
            ) : list.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {gt`No threads on ${{ label: request.label }}`}
              </p>
            ) : (
              <DiscoveryList>
                {list.map((thread) => {
                  const time = formatRelativeTimeLabel(
                    DateTime.formatIso(thread.updatedAt),
                    m,
                    nowMs,
                  );
                  return (
                    <DiscoveryListRow
                      key={thread.id}
                      icon={<MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />}
                      title={<span dir={textDirection(thread.title)}>{thread.title}</span>}
                      description={
                        thread.projectTitle === null ? time : `${thread.projectTitle} · ${time}`
                      }
                      action={
                        thread.working ? (
                          <Badge size="sm" variant="info">
                            {gt({ context: "thread status: a run is under way" })`Working`}
                          </Badge>
                        ) : thread.shelf === undefined ? null : (
                          <Badge size="sm" variant="secondary">
                            {thread.shelf === "settled"
                              ? gt({ context: "thread status" })`Settled`
                              : gt({ context: "thread status" })`Snoozed`}
                          </Badge>
                        )
                      }
                      onClick={() => {
                        closeLinkedThreads();
                        request.onOpenThread?.();
                        void navigate({
                          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
                          params: {
                            viaEnvironmentId: request.viaEnvironmentId,
                            linkedEnvironmentId: request.environmentId,
                            linkedThreadId: thread.id,
                          },
                        });
                      }}
                    />
                  );
                })}
              </DiscoveryList>
            )}
            {threads.data?.truncated ? (
              <p className="text-xs text-muted-foreground">
                {gt`Showing the newest ${{ count: list.length }} threads.`}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={threads.isPending} onClick={() => threads.refresh()}>
            <RefreshIcon refreshing={threads.isPending} />
            {gt({ context: "verb, reloads a list" })`Refresh`}
          </Button>
          <DialogClose render={<Button variant="outline" />}>
            <T>Close</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
