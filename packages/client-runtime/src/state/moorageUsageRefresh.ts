// oxlint-disable effecttsgo/global-date -- readings are aged against the wall clock.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { type AccountUsage, accountUsageReader } from "@t3tools/shared/moorageAccountUsage";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { M } from "gt-i18n";

import {
  formatRelativeTimeLabel,
  formatRelativeTimeSentence,
  updatedAgo,
} from "../relativeTime.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import { refreshUsageLimits } from "./usage.ts";

const MINUTE = 60_000;
const REFRESH_AFTER_MS = 5 * MINUTE;
const SAY_AGE_AFTER_MS = 15 * MINUTE;
/**
 * The server answers first and pushes the new readings a few hundred milliseconds later. With
 * nothing to ask, the wait keeps the ages' extra render out of the picker's opening.
 */
const SETTLE_MS = 1_000;

/**
 * Whether the readings in the open model picker are as new as they get. Each opening starts at
 * false, so an old reading gets its chance to be replaced before it says its age.
 */
export const usageReadingsSettledAtom = Atom.make(false).pipe(
  Atom.withLabel("moorage:usage-readings-settled"),
);

/**
 * Call when a person opens the model picker, never while it is only prepared: each check starts a
 * process per Codex account. Asks only when some account's reading is old, and
 * `refreshUsageLimits` keeps it to one check in five minutes.
 */
export async function refreshOldUsageLimits(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly presentationsAtom: ReturnType<
    typeof createEnvironmentPresentationAtoms
  >["presentationsWithProvidersAtom"];
  readonly refreshProviders: ReturnType<typeof createServerEnvironmentAtoms>["refreshProviders"];
  readonly environmentId: EnvironmentId;
}): Promise<void> {
  const { registry, environmentId } = input;
  registry.set(usageReadingsSettledAtom, false);
  const now = Date.now();
  const presentations = registry.get(input.presentationsAtom);
  const environment = presentations.get(environmentId);
  const read = accountUsageReader({ presentations, environmentId, now });
  const isOld = ({ enabled, auth, instanceId }: ServerProvider) => {
    // The server never reads these again.
    if (!enabled || auth.status === "unauthenticated") return false;
    const usage = read(instanceId, null);
    return usage !== null && now - Date.parse(usage.limits.checkedAt) >= REFRESH_AFTER_MS;
  };
  if (
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.providers.some(isOld)
  ) {
    await refreshUsageLimits(
      environmentId,
      () =>
        runAtomCommand(
          registry,
          input.refreshProviders,
          { environmentId, input: { limitsOnly: true, fresh: false } },
          { reportFailure: false },
        ),
      true,
    );
  }
  // oxlint-disable-next-line effecttsgo/global-timers -- plain async function the clients call from handlers and effects
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  registry.set(usageReadingsSettledAtom, true);
}

/**
 * "Updated 20m ago", or short "20m ago", once an account's newest reading is that old; else null.
 * A failed read keeps the old numbers with the time they were read.
 */
export function usageReadingAge(
  usage: AccountUsage,
  now: number,
  resolve: M,
  style: "full" | "short" = "full",
): string | null {
  const { checkedAt } = usage.limits;
  if (!(now - Date.parse(checkedAt) >= SAY_AGE_AFTER_MS)) return null;
  return style === "short"
    ? formatRelativeTimeLabel(checkedAt, resolve, now)
    : formatRelativeTimeSentence(checkedAt, updatedAgo, resolve, now);
}
