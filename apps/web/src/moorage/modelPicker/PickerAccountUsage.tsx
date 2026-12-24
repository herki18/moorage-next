import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  type AccountUsage,
  accountUsageForInstance,
  accountUsageForModel,
  usageLevel,
} from "@t3tools/shared/moorageAccountUsage";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { providerClients } from "../../components/settings/providerDriverMeta";
import { barColor } from "../../components/usage/UsageLimits";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { formatUpcomingTimestamp } from "../../timestampFormat";

export interface PickerAccountUsage {
  /** Each account's shared limits, by the instance that spends it. */
  readonly byInstance: ReadonlyMap<ProviderInstanceId, AccountUsage>;
  readonly now: number;
}

/** The picker's numbers as of opening it, like the Usage page's at load. */
export function usePickerAccountUsage(
  environmentId: EnvironmentId | null,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): PickerAccountUsage {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const [now] = useState(() => Date.now());
  const byInstance = new Map<ProviderInstanceId, AccountUsage>();
  if (config) {
    for (const entry of entries) {
      const usage = accountUsageForInstance({
        instanceId: entry.instanceId,
        model: null,
        providers: config.providers,
        sources: config.usageLimitSources ?? [],
        now,
      });
      if (usage) byInstance.set(entry.instanceId, usage);
    }
  }
  return { byInstance, now };
}

const LEVEL_TEXT = {
  ok: "text-muted-foreground",
  low: "text-warning-foreground",
  out: "text-destructive-foreground",
} as const;

function limitColor(usage: AccountUsage): string {
  if (usage.level === "out") return "var(--destructive)";
  if (usage.level === "low") return "var(--warning)";
  return normalizeProviderAccentColor(usage.account.accentColor) ?? barColor(usage.account.driver);
}

function MiniBar({ usage, className }: { usage: AccountUsage; className?: string }) {
  const color = limitColor(usage);
  const left = usage.tightest ? remainingPercent(usage.tightest) : 100;
  return (
    <span
      aria-hidden
      className={cn("block h-0.75 overflow-hidden rounded-full bg-foreground/10", className)}
    >
      <span
        className="block h-full rounded-full"
        style={{ width: `${left}%`, background: color }}
      />
    </span>
  );
}

function useLimitSummary(window: ServerProviderUsageWindow | undefined, short = false) {
  const gt = useGT();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  if (!window) return null;
  const remaining = remainingPercent(window);
  const limit = window.label;
  if (showUsed)
    return gt`${{ limit }} ${{ used: usageLimitDisplayPercent(remaining, true) }}% used`;
  return short ? gt`${{ limit }} ${{ remaining }}%` : gt`${{ limit }} ${{ remaining }}% left`;
}

function AccountStatus({ usage, now }: { usage: AccountUsage; now: number }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const tightest = usage.tightest;
  const summary = useLimitSummary(tightest ?? usage.account.limits.windows[0]);
  if (usage.level === "out" && tightest?.resetsAt) {
    const time = formatUpcomingTimestamp(tightest.resetsAt, timestampFormat, now, undefined, m);
    return <span className={LEVEL_TEXT.out}>{gt`Out till ${{ time }}`}</span>;
  }
  return <span className={LEVEL_TEXT[usage.level]}>{summary}</span>;
}

/**
 * What a provider tab says about its account: in the narrow rail a bar and a warning dot on the
 * icon, in the wide list the name, plan and what's left.
 */
export function AccountRailDetails(props: {
  readonly entry: ProviderInstanceEntry;
  readonly usage: AccountUsage | undefined;
  readonly inUse: boolean;
  readonly wide: boolean;
  readonly now: number;
}) {
  const { usage } = props;
  if (!props.wide) {
    return usage ? (
      <>
        <MiniBar usage={usage} className="absolute inset-x-2 bottom-1" />
        {usage.level === "ok" ? null : (
          <span
            aria-hidden
            className={cn(
              "absolute top-1 right-1 z-40 size-1.5 rounded-full ring-2 ring-popover",
              usage.level === "low" ? "bg-warning" : "bg-destructive",
            )}
          />
        )}
      </>
    ) : null;
  }
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate text-sm leading-snug">{props.entry.displayName}</span>
        {props.inUse ? (
          <span className="ms-auto shrink-0 text-2xs text-primary">
            <T context="the account the selected model runs on">In use</T>
          </span>
        ) : null}
      </span>
      {usage ? (
        <>
          <span className="flex min-w-0 gap-1 text-xs leading-snug">
            {usage.account.plan ? (
              <span className="min-w-0 shrink truncate text-muted-foreground">
                {usage.account.plan}
              </span>
            ) : null}
            <span className="shrink-0">
              <AccountStatus usage={usage} now={props.now} />
            </span>
          </span>
          <MiniBar usage={usage} className="mt-0.5 w-full" />
        </>
      ) : null}
    </span>
  );
}

/** Names a run of accounts from one provider in the wide list. */
export function AccountGroupHeader({ driver }: { driver: ProviderInstanceEntry["driverKind"] }) {
  return (
    <div className="px-2 pt-2 pb-0.5 text-2xs font-medium text-muted-foreground">
      {providerClients.get(driver)?.label ?? driver}
    </div>
  );
}

/** Whether the wide list groups accounts: only when some provider has more than one. */
export function groupsAccounts(entries: ReadonlyArray<ProviderInstanceEntry>): boolean {
  const drivers = new Set<string>();
  for (const entry of entries) {
    if (drivers.has(entry.driverKind)) return true;
    drivers.add(entry.driverKind);
  }
  return false;
}

/** The open tab's account limits, above its models: the Usage page's numbers in a narrow column. */
export function PickerUsageBlock(props: {
  readonly usage: AccountUsage | undefined;
  readonly now: number;
}) {
  if (!props.usage) return null;
  const { account } = props.usage;
  const color = normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver);
  return (
    <div
      className="mx-2 mb-1.5 grid shrink-0 grid-cols-[minmax(0,auto)_minmax(3rem,1fr)_auto_auto] items-center gap-x-2.5 gap-y-1 rounded-md border border-border/70 px-2.5 py-1.5 text-xs"
      data-model-picker-usage
    >
      {account.limits.windows.map((window) => (
        <PickerUsageRow key={window.id} window={window} color={color} now={props.now} />
      ))}
    </div>
  );
}

function PickerUsageRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const remaining = remainingPercent(props.window);
  const shown = usageLimitDisplayPercent(remaining, showUsed);
  const level = usageLevel(props.window);
  const resetsIn = formatResetsIn(props.window, props.now, m, "in");
  return (
    <>
      <span className="truncate text-muted-foreground">{props.window.label}</span>
      <span aria-hidden className="block h-1.5 overflow-hidden rounded-full bg-foreground/10">
        <span
          className="block h-full rounded-full"
          style={{
            width: `${shown}%`,
            background:
              level === "out"
                ? "var(--destructive)"
                : level === "low"
                  ? "var(--warning)"
                  : props.color,
          }}
        />
      </span>
      <span className={cn("text-right tabular-nums", LEVEL_TEXT[level])}>
        {showUsed ? gt`${{ used: shown }}% used` : gt`${{ remaining }}% left`}
      </span>
      <span className="text-right text-muted-foreground tabular-nums">{resetsIn ?? ""}</span>
    </>
  );
}

/** What's left of the limit a model row spends. */
export function ModelRowUsage(props: {
  readonly usage: AccountUsage | undefined;
  readonly model: string;
  readonly now: number;
}) {
  if (!props.usage) return null;
  const usage = accountUsageForModel(props.usage.account, props.model, props.now);
  return usage.tightest ? <ModelRowUsageText usage={usage} window={usage.tightest} /> : null;
}

function ModelRowUsageText({
  usage,
  window,
}: {
  usage: AccountUsage;
  window: ServerProviderUsageWindow;
}) {
  const summary = useLimitSummary(window, true);
  return (
    <span className={cn("shrink-0 text-xs tabular-nums", LEVEL_TEXT[usage.level])}>{summary}</span>
  );
}
