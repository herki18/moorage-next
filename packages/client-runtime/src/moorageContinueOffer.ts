import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import type { AccountUsage } from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent } from "@t3tools/shared/usageLimits";

import { continueOnAccount } from "./moorageContinueOn.ts";
import type { ThreadStructure } from "./state/models.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import {
  canResumeThread,
  deriveResumableRunId,
  deriveThreadStructureRuntime,
} from "./state/threadExecution.ts";
import { threadSupportsProviderHandoff } from "./state/threadWorkflows.ts";

/** What a used-up thread would take along to another account. */
export interface ContinueSource {
  /** The account that ran out. */
  readonly instanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  /** Whether it can go on from a summary, and so on an account with other session files. */
  readonly canHandOff: boolean;
}

/** Null when Resume could not continue the thread's last run. */
export function continueSource(thread: ThreadStructure | null): ContinueSource | null {
  if (thread === null) return null;
  const runId = deriveResumableRunId(thread, deriveThreadStructureRuntime(thread));
  const run = thread.runs.find(({ id }) => id === runId);
  if (run === undefined || !canResumeThread(thread, run.id, false)) return null;
  return {
    instanceId: run.providerInstanceId,
    projectId: thread.thread.projectId,
    modelSelection: thread.thread.modelSelection,
    canHandOff: threadSupportsProviderHandoff(thread),
  };
}

export interface ContinueOffer {
  readonly account: string;
  /** What the account has left, such as "62%". */
  readonly share: string;
  readonly keepsSession: boolean;
  readonly selection: ModelSelection;
}

/** The account a limit notice offers to continue on, among those the model picker would allow. */
export function continueOffer(input: {
  readonly source: ContinueSource;
  readonly config: Pick<ServerConfig, "providers" | "settings" | "managedPolicy">;
  /** `accountUsageReader`'s. */
  readonly usage: (instanceId: ProviderInstanceId, model: string | null) => AccountUsage | null;
}): ContinueOffer | null {
  const { source, config, usage } = input;
  const own = config.providers.find(({ instanceId }) => instanceId === source.instanceId);
  if (!own || !isManagedDriverAllowed(config.managedPolicy, own.driver)) return null;
  const session = own.continuation?.groupKey;
  // As the pickers lock a thread that can't be handed off. Without the group, Antigravity's
  // history could land in another Google profile.
  const takesThread = (provider: ServerProvider) =>
    source.canHandOff ||
    (session ? provider.continuation?.groupKey === session : provider.driver !== "antigravity");
  const named = source.modelSelection.model;
  const model = own.models.some(({ slug }) => slug === named)
    ? named
    : (own.models.find(({ aliases }) => aliases?.includes(named))?.slug ?? named);
  const found = continueOnAccount({
    providers: config.providers.filter(
      (provider) =>
        provider === own ||
        (takesThread(provider) &&
          provider.installed &&
          provider.availability !== "unavailable" &&
          resolveReportedProviderEnabled(config.settings, source.projectId, provider)),
    ),
    current: own.instanceId,
    model,
    usage,
  });
  if (!found) return null;
  const { tightest } = found.usage;
  return {
    account: resolveProviderInstanceDisplayName(found.provider),
    share: `${tightest ? remainingPercent(tightest) : 100}%`,
    keepsSession: found.keepsSession,
    selection: { ...source.modelSelection, instanceId: found.provider.instanceId, model },
  };
}
