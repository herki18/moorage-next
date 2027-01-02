import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import {
  refreshOldUsageLimits,
  usageReadingAge,
  usageReadingsSettledAtom,
} from "@t3tools/client-runtime/state/moorage-usage-refresh";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  type AccountUsage,
  accountUsageForModel,
  accountUsageReader,
  hasReset,
  usageLevel,
} from "@t3tools/shared/moorageAccountUsage";
import { limitName, outTill as outTillText } from "@t3tools/shared/moorageAccountUsageCopy";
import {
  remainingPercent,
  resetCountdown,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { Fragment, useContext, useEffect, useEffectEvent } from "react";

import { AccountSummary } from "../../components/chat/ComposerUsageLimits";
import { providerClients } from "../../components/settings/providerDriverMeta";
import { barColor, type LimitMark } from "../../components/usage/UsageLimits";
import { InlineButton } from "../../components/ui/button";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
} from "../../components/usage/usagePagePreferences";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { formatShortTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";

export interface PickerAccountUsage {
  /** Each account's shared limits, by the instance that spends it. */
  readonly byInstance: ReadonlyMap<ProviderInstanceId, AccountUsage>;
  readonly now: number;
}

/** One clock for the picker, the model button and its card, so they see a limit reset together. */
export const usePickerNow = () => Date.parse(`${useNowMinute()}:00Z`);

/** Follows the clock: the picker can be prepared long before it opens. */
export function usePickerAccountUsage(
  environmentId: EnvironmentId | null,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): PickerAccountUsage {
  // The clock first: a hook between `presentations` and its reads stops the compiler caching this.
  const now = usePickerNow();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const byInstance = new Map<ProviderInstanceId, AccountUsage>();
  if (environmentId) {
    const read = accountUsageReader({ presentations, environmentId, now });
    for (const { instanceId } of entries) {
      const usage = read(instanceId, null);
      if (usage) byInstance.set(instanceId, usage);
    }
  }
  return { byInstance, now };
}

/** Checks old limits when a person opens the picker. The numbers change in place. */
export function useRefreshUsageOnOpen(environmentId: EnvironmentId | null, open: boolean): void {
  const registry = useContext(RegistryContext);
  const refresh = useEffectEvent(() => {
    if (environmentId === null) return;
    void refreshOldUsageLimits({
      registry,
      presentationsAtom: environmentPresentations.presentationsWithProvidersAtom,
      refreshProviders: serverEnvironment.refreshProviders,
      environmentId,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for new limits on every open; a parent, a keybinding or the palette can open the picker, so no one handler sees them all
  useEffect(() => {
    if (open) refresh();
  }, [open]);
}

/** How old an account's numbers are, once the picker could not get newer ones. */
function useReadingAge() {
  const m = useMessages();
  const settled = useAtomValue(usageReadingsSettledAtom);
  return (usage: AccountUsage | undefined, now: number, style: "full" | "short") =>
    settled && usage ? usageReadingAge(usage, now, m, style) : null;
}

/** The limit whose reset says how long the rest has to last: the weekly one, or the only one. */
const lastingLimit = (windows: ReadonlyArray<ServerProviderUsageWindow>) =>
  windows.find(({ kind }) => kind === "weekly") ?? (windows.length === 1 ? windows[0] : undefined);

const LEVEL_TEXT = {
  ok: "text-muted-foreground",
  low: "text-warning-foreground",
  out: "text-destructive-foreground",
} as const;

/**
 * How a limit's bar is drawn: a used-up one is full in the danger color, whichever way the bars
 * fill, so it never looks like missing data. Null is a limit that has reset: all of it is there.
 */
function useLimitMark() {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  return (window: ServerProviderUsageWindow | null, account: AccountUsage["account"]) => {
    const level = usageLevel(window);
    return {
      level,
      fill:
        level === "out"
          ? 100
          : usageLimitDisplayPercent(window ? remainingPercent(window) : 100, showUsed),
      color:
        level === "out"
          ? "var(--destructive)"
          : level === "low"
            ? "var(--warning)"
            : (normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver)),
    };
  };
}

/** The limits on the model button's card, which the Usage page's own rows draw, as the picker's. */
export function useCardLimits(usage: AccountUsage | null, now: number) {
  const gt = useGT();
  const limitMark = useLimitMark();
  const marks = new Map<string, LimitMark>();
  if (!usage) return { windows: [], marks };
  const windows = usage.windows.map((window) => {
    const reset = hasReset(window, now);
    const { level, ...bar } = limitMark(reset ? null : window, usage.account);
    marks.set(window.id, {
      ...bar,
      ...(level === "ok" ? {} : { className: LEVEL_TEXT[level] }),
      ...(reset
        ? { status: gt({ context: "a usage limit whose reset time has passed" })`Has reset` }
        : {}),
    });
    if (!reset) return window;
    // Without its reset time a row draws no countdown or pace.
    const { resetsAt: _resetsAt, ...rest } = window;
    return rest;
  });
  return { windows, marks };
}

function MiniBar({ usage, className }: { usage: AccountUsage; className?: string }) {
  const limitMark = useLimitMark();
  if (usage.deciding.length === 0) return null;
  const { fill, color } = limitMark(usage.tightest, usage.account);
  return (
    <span
      aria-hidden
      className={cn("block h-0.75 overflow-hidden rounded-full bg-foreground/10", className)}
    >
      <span
        className="block h-full rounded-full"
        style={{ width: `${fill}%`, background: color }}
      />
    </span>
  );
}

const providerLabel = (driver: ProviderInstanceEntry["driverKind"]) =>
  providerClients.get(driver)?.label ?? driver;

/**
 * What's left of a limit or used of it, by the limits setting, after the limit's name. Worded when
 * used even if `worded` is false, as a bare share reads as what's left.
 */
function useShare() {
  const gt = useGT();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  return (window: ServerProviderUsageWindow, worded: boolean) => {
    const remaining = remainingPercent(window);
    if (showUsed) {
      return gt({
        context: "follows a limit's name, as in Weekly 40% used",
      })`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`;
    }
    return worded
      ? gt({ context: "follows a limit's name, as in Weekly 60% left" })`${{ remaining }}% left`
      : `${remaining}%`;
  };
}

/** "5h", "Week" or "Month" when that is enough to name a limit among the account's, else null. */
function useShortLimitName() {
  const gt = useGT();
  return (usage: AccountUsage, window: ServerProviderUsageWindow): string | null => {
    if (usage.deciding.filter(({ kind }) => kind === window.kind).length !== 1) return null;
    // As read: a session a spent week blocks no longer carries its own length.
    const minutes = usage.account.limits.windows.find(
      ({ id }) => id === window.id,
    )?.windowDurationMins;
    switch (window.kind) {
      case "session":
        return minutes && minutes % 60 === 0
          ? gt({
              context: "short name of a usage limit lasting some hours",
            })`${{ hours: minutes / 60 }}h`
          : null;
      case "weekly":
        return gt({ context: "short name of a weekly usage limit" })`Week`;
      case "monthly":
        return gt({ context: "short name of a monthly usage limit" })`Month`;
      default:
        return null;
    }
  };
}

function useOutTill() {
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (usage: AccountUsage | undefined, now: number): string | null => {
    const resetsAt = usage?.level === "out" ? usage.tightest?.resetsAt : undefined;
    if (!resetsAt) return null;
    return outTillText(
      resetsAt,
      now,
      {
        time: (iso) => formatShortTimestamp(iso, timestampFormat),
        dateAndTime: (iso) => formatUpcomingTimestamp(iso, timestampFormat, now, undefined, m),
      },
      m,
    );
  };
}

/** Everything the wide row shows, as a screen reader says it and a tooltip spells it out. */
export function useAccountTabLabel(
  entry: ProviderInstanceEntry,
  usage: AccountUsage | undefined,
  inUse: boolean,
  now: number,
): string {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const outTill = useOutTill();
  const readingAge = useReadingAge();
  const lowLimit = useLowLimit();
  const provider = providerLabel(entry.driverKind);
  const deciding = usage?.deciding ?? [];
  const live = deciding.filter((window) => !hasReset(window, now));
  const back = outTill(usage, now);
  const lasting = back ? undefined : lastingLimit(live);
  return [
    entry.displayName,
    provider === entry.displayName ? null : provider,
    usage?.account.plan,
    ...live.flatMap((window) => {
      const label = limitName(window, m);
      const remaining = remainingPercent(window);
      return [
        showUsed
          ? gt`${{ label }}: ${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
          : gt`${{ label }}: ${{ remaining }}% left`,
        window === lasting ? formatResetsIn(window, now, m) : null,
      ];
    }),
    deciding.length > 0 && live.length === 0
      ? gt({ context: "a usage limit whose reset time has passed" })`Has reset`
      : null,
    usage?.tightest && lowLimit(usage, limitName(usage.tightest, m)),
    back,
    readingAge(usage, now, "full"),
    usage ? null : gt`Usage not reported`,
    inUse ? gt({ context: "the account the selected model runs on" })`In use` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** The account the model button spends and what's left of it for its model, for a screen reader. */
export function useModelButtonAccountLabel(
  environmentId: EnvironmentId | null,
  entry: ProviderInstanceEntry | null,
  model: string,
): string | null {
  const gt = useGT();
  const m = useMessages();
  const share = useShare();
  const outTill = useOutTill();
  const now = usePickerNow();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  if (!entry) return null;
  const usage = environmentId
    ? (accountUsageReader({ presentations, environmentId, now })(entry.instanceId, model) ??
      undefined)
    : undefined;
  const window = usage?.tightest;
  return [
    entry.displayName,
    window ? `${limitName(window, m)} ${share(window, true)}` : null,
    usage && !window && usage.deciding.length > 0
      ? gt({ context: "a usage limit whose reset time has passed" })`Has reset`
      : null,
    outTill(usage, now),
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The narrow rail's sign for an account that is low or used up: a triangle or a disc with a bar
 * across, so it reads without color. In the corner across from the account's initials.
 */
function LevelSign({ level }: { readonly level: "low" | "out" }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 8 8"
      className={cn(
        "absolute top-1 right-1 z-40 size-2 overflow-visible stroke-popover [paint-order:stroke]",
        level === "low" ? "fill-warning" : "fill-destructive",
      )}
      strokeWidth={3}
      strokeLinejoin="round"
      data-level={level}
    >
      {level === "low" ? (
        <path d="M4 0.25 8 7.5H0Z" />
      ) : (
        <>
          <circle cx={4} cy={4} r={4} />
          <path d="M2 3h4v2H2z" stroke="none" className="fill-popover" />
        </>
      )}
    </svg>
  );
}

/**
 * What a provider tab says about its account: a bar on the icon, with a sign in the narrow
 * rail, and in the wide list the name, plan and shared limits.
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
        <MiniBar usage={usage} className="absolute inset-x-2 bottom-0 z-40" />
        {usage.level === "ok" ? null : <LevelSign level={usage.level} />}
      </>
    ) : null;
  }
  return (
    <>
      {usage ? <MiniBar usage={usage} className="absolute bottom-1 left-2 w-6" /> : null}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-5",
              usage?.level === "out" && "text-muted-foreground",
            )}
          >
            {props.entry.displayName}
          </span>
          {usage ? <LowLimit usage={usage} /> : null}
          {props.inUse ? (
            <CheckIcon className="ms-auto size-3.5 shrink-0 text-primary" aria-hidden />
          ) : null}
        </span>
        {/* One line high: what doesn't fit beside the numbers wraps out of sight. */}
        <span className="flex h-4 flex-wrap gap-x-1 overflow-hidden text-xs leading-4 text-muted-foreground">
          {usage ? (
            <AccountShares usage={usage} now={props.now} />
          ) : (
            <span className="max-w-full truncate">
              <T>Usage not reported</T>
            </span>
          )}
        </span>
      </span>
    </>
  );
}

function useLowLimit() {
  const gt = useGT();
  return (usage: AccountUsage, limit: string): string | null =>
    usage.level === "low"
      ? gt({ context: "a usage limit with little left" })`${{ limit }} low`
      : null;
}

/** Which limit is low. Gives way before the account's name. */
function LowLimit({ usage }: { readonly usage: AccountUsage }) {
  const m = useMessages();
  const lowLimit = useLowLimit();
  const shortName = useShortLimitName();
  if (usage.level !== "low" || !usage.tightest) return null;
  const limit = shortName(usage, usage.tightest) ?? limitName(usage.tightest, m);
  return (
    <span className="min-w-0 shrink-999 truncate rounded-sm bg-warning/10 px-1 text-2xs leading-4 text-warning-foreground">
      {lowLimit(usage, limit)}
    </span>
  );
}

/**
 * An account's plan with what's left or used of its shared limits and how long that has to last,
 * or when it is back once used up. On a full line the plan gives way first.
 */
function AccountShares({ usage, now }: { readonly usage: AccountUsage; readonly now: number }) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const outTill = useOutTill();
  const shortName = useShortLimitName();
  const readingAge = useReadingAge();
  const live = usage.deciding.filter((window) => !hasReset(window, now));
  const named = live.map((window) => ({ window, name: shortName(usage, window) }));
  // Limits only their full names tell apart don't fit a row, so it names the deciding one.
  const shown = named.every(({ name }) => name !== null)
    ? named
    : usage.tightest
      ? [{ window: usage.tightest, name: limitName(usage.tightest, m) }]
      : [];
  const back = outTill(usage, now);
  const parts = [
    ...(back
      ? [{ key: "back", node: <span className={LEVEL_TEXT.out}>{back}</span> }]
      : shown.map(({ window, name }) => ({
          key: window.id,
          node: (
            <>
              {name}{" "}
              <span className={cn("tabular-nums", LEVEL_TEXT[usageLevel(window)])}>
                {/* Bare in both settings: with "used" after each, two limits don't fit. */}
                {usageLimitDisplayPercent(remainingPercent(window), showUsed)}%
              </span>
            </>
          ),
        }))),
    ...(usage.deciding.length > 0 && live.length === 0
      ? [
          {
            key: "reset",
            node: gt({ context: "a usage limit whose reset time has passed" })`Has reset`,
          },
        ]
      : []),
  ];
  const lasting = back ? undefined : lastingLimit(shown.map(({ window }) => window));
  // After the numbers, it reads as the reset of the last one.
  const countdown =
    lasting && lasting === shown.at(-1)?.window ? resetCountdown(lasting, now) : null;
  const age = readingAge(usage, now, "short");
  const { plan } = usage.account;
  return (
    <>
      <span className="flex max-w-full min-w-0">
        {plan ? <span className="min-w-0 truncate">{plan}</span> : null}
        <span className="max-w-full shrink-0 truncate">
          {parts.map(({ key, node }, index) => (
            <Fragment key={key}>
              {index > 0 || plan ? "\u00a0· " : null}
              {node}
            </Fragment>
          ))}
          {countdown?.kind === "in" ? (
            <span className="tabular-nums"> ↻{formatCompactRelativeElapsed(countdown.ms, m)}</span>
          ) : null}
        </span>
      </span>
      {age ? <span className="shrink-0">· {age}</span> : null}
    </>
  );
}

/** Whether the wide list sets providers apart: only when some provider has more than one. */
export function groupsAccounts(entries: ReadonlyArray<ProviderInstanceEntry>): boolean {
  const drivers = new Set<string>();
  for (const entry of entries) {
    if (drivers.has(entry.driverKind)) return true;
    drivers.add(entry.driverKind);
  }
  return false;
}

/** The open tab's account and its limits, above its models, as the Usage page shows them. */
export function PickerUsageBlock(props: {
  readonly usage: AccountUsage | undefined;
  readonly now: number;
  readonly onRequestClose: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const age = useReadingAge()(props.usage, props.now, "short");
  if (!props.usage) return null;
  const { account, limits } = props.usage;
  return (
    <div className="mx-2 my-1.5 flex shrink-0 flex-col gap-1.5 text-xs" data-model-picker-usage>
      <div className="flex min-w-0 items-baseline justify-between gap-2 px-2.5">
        <span className="min-w-0 truncate font-medium">
          <AccountSummary account={account} />
        </span>
        {age ? <span className="ms-auto shrink-0 text-muted-foreground">{age}</span> : null}
        <InlineButton
          className="shrink-0"
          onClick={() => {
            props.onRequestClose?.();
            saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
            void navigate({ to: "/usage" });
          }}
        >
          <T context="link to the Usage page">Usage</T>
        </InlineButton>
      </div>
      <div className="grid grid-cols-[minmax(0,auto)_minmax(3rem,1fr)_auto_auto] items-center gap-x-2.5 gap-y-1 rounded-md border border-border/70 px-2.5 py-1.5">
        {limits.windows.map((window) => (
          <PickerUsageRow key={window.id} window={window} account={account} now={props.now} />
        ))}
      </div>
    </div>
  );
}

function PickerUsageRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly account: AccountUsage["account"];
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const share = useShare();
  const limitMark = useLimitMark();
  const reset = hasReset(props.window, props.now);
  const { level, fill, color } = limitMark(reset ? null : props.window, props.account);
  const resetsIn = reset ? null : formatResetsIn(props.window, props.now, m, "in");
  return (
    <>
      <span className="truncate text-muted-foreground">{limitName(props.window, m)}</span>
      <span aria-hidden className="block h-1.5 overflow-hidden rounded-full bg-foreground/10">
        <span
          className="block h-full rounded-full"
          style={{ width: `${fill}%`, background: color }}
        />
      </span>
      <span className={cn("text-right tabular-nums", LEVEL_TEXT[level])}>
        {reset
          ? gt({ context: "a usage limit whose reset time has passed" })`Has reset`
          : share(props.window, true)}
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
  const m = useMessages();
  const share = useShare();
  const shortName = useShortLimitName();
  if (!props.usage) return null;
  const usage = accountUsageForModel(props.usage, props.model, props.now);
  const window = usage.tightest;
  if (!window) return null;
  // Only a limit every model shares can go by its short name; a model's own needs its full one.
  const shared = props.usage.deciding.some(({ id }) => id === window.id);
  return (
    <span className="shrink-0 text-xs text-muted-foreground">
      {(shared ? shortName(props.usage, window) : null) ?? limitName(window, m)}{" "}
      <span aria-hidden className={cn("tabular-nums", LEVEL_TEXT[usage.level])}>
        {share(window, false)}
      </span>
      <span className="sr-only">{share(window, true)}</span>
    </span>
  );
}

/**
 * What's left of the limit that stops a model first, or when it can go on, shorter on a narrow
 * screen. For one model's usage.
 */
export function AccountRoom({
  usage,
  now,
}: {
  readonly usage: AccountUsage;
  readonly now: number;
}) {
  const m = useMessages();
  const share = useShare();
  const shortName = useShortLimitName();
  const outTill = useOutTill();
  const window = usage.tightest;
  if (!window) return null;
  const out = outTill(usage, now);
  const limit = shortName(usage, window) ?? limitName(window, m);
  return (
    <span className={cn("shrink-0 text-xs tabular-nums", LEVEL_TEXT[usage.level])}>
      {out ?? (
        <>
          {limit} <span className="max-sm:hidden">{share(window, true)}</span>
          <span className="sm:hidden">{share(window, false)}</span>
        </>
      )}
    </span>
  );
}
