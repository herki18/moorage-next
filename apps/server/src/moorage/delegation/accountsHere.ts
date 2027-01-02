import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { accountUsageReader } from "@t3tools/shared/moorageAccountUsage";

/** Long enough for a provider to answer, short enough not to hold up what waits for it. */
export const LIMITS_TIMEOUT = "4 seconds";

const HERE = EnvironmentId.make("here");

/** Reads what is left on this server's own accounts. */
export const usageHere = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageLimitSources: UsageLimitSourceSnapshots;
  readonly now: number;
}) =>
  accountUsageReader({
    presentations: new Map([
      [
        HERE,
        {
          entry: { target: { label: "" } },
          serverConfig: {
            providers: input.providers,
            usageLimitSources: input.usageLimitSources,
          },
        },
      ],
    ]),
    environmentId: HERE,
    now: input.now,
  });
