import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";

/**
 * Why the managed policy here lets no link send a copy, or null. A copy that came before the policy
 * is not used either: the server that sent it could no longer take it back.
 */
export const refusedByPolicy = (policy: ManagedPolicySummary | undefined) => {
  if (policy?.limits?.linkedEnvironments === false) return "linked_environments_off" as const;
  const most = policy?.limits?.maxRuntimeMode;
  return most === undefined || most === "full-access" ? null : ("not_a_full_access_link" as const);
};
