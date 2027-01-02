import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpUsageLeft } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import { type AccountUsage, accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { UsageLimitSources } from "../../usage/UsageLimitSources.ts";

/** Long enough for a provider to answer, short enough not to hold up what waits for it. */
export const LIMITS_TIMEOUT = "4 seconds";

const HERE = EnvironmentId.make("here");

/** Reads what each account has left, as the app's Usage page shows it. */
export const readAccountUsage = Effect.fn("moorage.readAccountUsage")(function* (
  providers: ReadonlyArray<ServerProvider>,
) {
  const sources = yield* Effect.serviceOption(UsageLimitSources);
  const usageLimitSources = Option.isSome(sources) ? yield* sources.value.current : [];
  return accountUsageReader({
    presentations: new Map([
      [HERE, { entry: { target: { label: "" } }, serverConfig: { providers, usageLimitSources } }],
    ]),
    environmentId: HERE,
    now: yield* Clock.currentTimeMillis,
  });
});

const FINE: OrchestratorMcpUsageLeft = {};

/** Nothing when the account is fine or reports no limits. */
function usageLeft(usage: AccountUsage | null): OrchestratorMcpUsageLeft {
  if (usage === null || usage.level === "ok") return FINE;
  if (usage.level === "low") return { usageLeft: "low" };
  const backAt = usage.tightest?.resetsAt;
  return { usageLeft: "none", ...(backAt === undefined ? {} : { backAt }) };
}

/** Sorts the one to use first to the front: fine, low, then used up by when it is back. */
function severity({ usageLeft, backAt }: OrchestratorMcpUsageLeft): number {
  if (usageLeft === undefined) return -2;
  if (usageLeft === "low") return -1;
  return backAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(backAt);
}

/**
 * What an agent is told an account has left. The account says what holds for every model it has;
 * `ofModel` adds what is worse for one model, since a model can have a limit of its own.
 */
export function agentUsageLeft(
  provider: ServerProvider,
  read: (instanceId: ServerProvider["instanceId"], model: string | null) => AccountUsage | null,
) {
  const { instanceId, models } = provider;
  const byModel = new Map(models.map(({ slug }) => [slug, usageLeft(read(instanceId, slug))]));
  const ofAccount =
    byModel.size === 0
      ? usageLeft(read(instanceId, null))
      : [...byModel.values()].reduce((best, next) =>
          severity(next) < severity(best) ? next : best,
        );
  return {
    ofAccount,
    ofModel: (slug: string) => {
      const own = byModel.get(slug) ?? FINE;
      return severity(own) > severity(ofAccount) ? own : FINE;
    },
  };
}
