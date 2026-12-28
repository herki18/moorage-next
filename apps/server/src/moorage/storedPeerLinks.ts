import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { PeerLinks } from "../peer/PeerLinks.ts";

/**
 * The unexpired links as they are stored, with their access and addresses, without asking a peer:
 * `peerLinks.list` contacts every one. The status is what was last known.
 */
export const storedPeerLinks = Effect.fn("moorage.storedPeerLinks")(function* (
  links: Pick<PeerLinks["Service"], "names" | "get">,
) {
  const stored = yield* Effect.forEach(yield* links.names, ({ environmentId }) =>
    links.get(environmentId),
  );
  return stored.flatMap(Option.toArray).map((link): PeerLinkSummary => ({
    ...link,
    status: link.lastError === null ? "reachable" : "unreachable",
  }));
});
