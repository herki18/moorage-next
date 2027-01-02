import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type Delegation,
  RecentDelegationsSchema,
  withRecentDelegation,
} from "@t3tools/client-runtime/moorage-delegation";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

const NONE: ReadonlyArray<Delegation> = [];

// Accounts belong to a machine, so each machine has its own.
const keyOf = (environmentId: EnvironmentId) => `moorage:recent-delegations:${environmentId}:v1`;

export const useRecentDelegations = (environmentId: EnvironmentId) =>
  useLocalStorage(keyOf(environmentId), NONE, RecentDelegationsSchema)[0];

export function rememberDelegation(environmentId: EnvironmentId, used: Delegation) {
  writeLocalStorageValue(
    keyOf(environmentId),
    (recent) => withRecentDelegation(recent, used),
    NONE,
    RecentDelegationsSchema,
  );
}
