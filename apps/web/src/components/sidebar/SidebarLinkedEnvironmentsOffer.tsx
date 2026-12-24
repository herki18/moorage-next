import { useAtomValue } from "@effect/atom-react";
import { linkedEnvironmentsToOffer } from "@t3tools/client-runtime/linked-thread";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { Link2Icon } from "lucide-react";
import { memo } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useAddLinkedEnvironment } from "../../hooks/useAddLinkedEnvironment";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePrimaryEnvironment } from "../../state/environments";
import { offersLinkedEnvironmentsAtom, peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

const DISMISSED_KEY = "t3code:linked-environment-offers-dismissed";
const DismissedEnvironmentIds = Schema.Array(EnvironmentId);

/** Machines the primary environment links to with full access that this device has not added. */
export const SidebarLinkedEnvironmentsOffer = memo(function SidebarLinkedEnvironmentsOffer() {
  const primary = usePrimaryEnvironment();
  if (primary === null || primary.connection.phase !== "connected") return null;
  return <PermittedOffer viaEnvironmentId={primary.environmentId} via={primary.label} />;
});

type OfferProps = { readonly viaEnvironmentId: EnvironmentId; readonly via: string };

function PermittedOffer(props: OfferProps) {
  const offersLinks = useAtomValue(offersLinkedEnvironmentsAtom(props.viaEnvironmentId));
  const canRead = useEnvironmentScope(props.viaEnvironmentId, AuthAccessReadScope);
  const canPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(props.viaEnvironmentId),
  );
  return offersLinks && canRead && canPair ? <LinkedEnvironmentsOffer {...props} /> : null;
}

function LinkedEnvironmentsOffer({ viaEnvironmentId, via }: OfferProps) {
  const gt = useGT();
  const links = useEnvironmentQuery(
    peerLinkEnvironment.list({ environmentId: viaEnvironmentId, input: {} }),
  );
  // Listing probes every linked machine, so it is read on show, never on a timer. The key is the
  // Settings list's: both read the same query.
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments:${viaEnvironmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const saved = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const removed = useAtomValue(environmentCatalog.removedEnvironmentIdsValueAtom);
  const [dismissed, setDismissed] = useLocalStorage(DISMISSED_KEY, [], DismissedEnvironmentIds);
  const addLinked = useAddLinkedEnvironment(viaEnvironmentId);
  const offered = linkedEnvironmentsToOffer({
    viaEnvironmentId,
    links: links.data?.links ?? [],
    saved,
    removed,
    dismissed: new Set(dismissed),
  });
  if (offered.length === 0) return null;
  const notNow = () =>
    setDismissed((current) => [
      ...new Set([...current, ...offered.map((link) => link.environmentId)]),
    ]);
  const addButton = (link: (typeof offered)[number]) => {
    const adding = addLinked.isAdding(link.environmentId);
    return (
      <Button
        size="micro"
        variant="outline"
        disabled={adding}
        aria-label={gt`Add ${{ label: link.label }} to this device`}
        onClick={() =>
          void addLinked.add({
            environmentId: link.environmentId,
            label: link.label,
            host: link.urls[0] ?? null,
          })
        }
      >
        {adding ? <Spinner /> : null}
        {gt({ context: "verb, adds a linked machine to this device" })`Add`}
      </Button>
    );
  };
  const only = offered.length === 1 ? offered[0]! : null;
  return (
    <Alert variant="sidebar" role="status">
      <Link2Icon />
      <AlertTitle>
        <span className="wrap-anywhere">
          {only === null
            ? gt`${{ count: offered.length }} machines are linked to ${{ via }}`
            : gt`${{ label: only.label }} is linked to ${{ via }}`}
        </span>
      </AlertTitle>
      <AlertDescription>
        {only === null ? (
          <>
            <T>Add them to this device?</T>
            <ul className="mt-1 flex flex-col gap-1">
              {offered.map((link) => (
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
        <Button size="micro" variant="ghost" onClick={notNow}>
          <T>Not now</T>
        </Button>
        {only === null ? null : addButton(only)}
      </AlertAction>
    </Alert>
  );
}
