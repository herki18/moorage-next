import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { lastScopeSlug } from "../../products/store";
import { serverInAddress } from "../server";

/** The Artifacts page with only what one thread holds. */
export const threadArtifactsPage = ({ environmentId, threadId }: ScopedThreadRef) =>
  ({
    to: "/products/$projectSlug",
    params: { projectSlug: lastScopeSlug() },
    search: { view: "artifacts", thread: threadId, env: serverInAddress(environmentId) },
  }) as const;
