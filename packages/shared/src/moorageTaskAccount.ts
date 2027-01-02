import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { findProviderModel, isProviderRunnable, type ModelListSource } from "./listedModels.ts";
import type { AccountUsage } from "./moorageAccountUsage.ts";
import { pickAnyAccount } from "./moorageAnyAccount.ts";

type TaskModel = Pick<ModelSelection, "instanceId" | "model">;

/** The other accounts of the task's provider that have its model and may run in its project. */
export function otherTaskAccounts(
  source: ModelListSource,
  projectId: ProjectId | null,
  { instanceId, model }: TaskModel,
): ReadonlyArray<ServerProvider> {
  const own = source.providers.find((provider) => provider.instanceId === instanceId);
  if (!own) return [];
  return source.providers.filter(
    (provider) =>
      provider.driver === own.driver &&
      provider.instanceId !== instanceId &&
      provider.status !== "error" &&
      isProviderRunnable(source, projectId, provider) &&
      findProviderModel(provider, model) !== undefined,
  );
}

/**
 * The account a run starts on because the task's own is used up for its model. Null when its own can
 * go on, or when no other has anything left. The server starts runs by it and the apps warn by it.
 */
export function accountInsteadOfTasks(
  source: ModelListSource,
  projectId: ProjectId | null,
  selection: TaskModel,
  /** `accountUsageReader`'s. */
  usage: (instanceId: ProviderInstanceId, model: string | null) => AccountUsage | null,
): ProviderInstanceId | null {
  const { instanceId: own, model } = selection;
  if (usage(own, model)?.level !== "out") return null;
  return pickAnyAccount({
    choices: otherTaskAccounts(source, projectId, selection).map(({ instanceId }) => ({
      instanceId,
      usage: usage(instanceId, model),
    })),
    own,
    given: new Map(),
  }).instanceId;
}
